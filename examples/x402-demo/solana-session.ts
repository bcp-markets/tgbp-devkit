/**
 * An agent streams 150 units of data at 1p of test tGBP a unit, in one MPP
 * session on Solana devnet, from a wallet that holds no SOL. It escrows a
 * 200p deposit, pays each unit with an off-chain voucher, then closes: the
 * seller settles the last voucher and returns the unused 50p. The open and
 * the close are the only two on-chain transactions. The seller is the example
 * in `examples/x402-seller`, run in this process. This is the end-to-end test
 * of the kit's MPP sessions: it exits 1 if any check fails.
 *
 *   pnpm x402:solana-session | tee examples/x402-demo/solana-session-run.log
 *
 * The payer and the seller are fresh keys made in memory for this run and
 * never written down. The demo prints one runnable line for each, then waits
 * up to 15 minutes for:
 *
 * - 0.05 devnet SOL for the seller. The seller pays the open transaction's
 *   fee and the channel's rent, which the close returns, and the close's fee:
 *
 *   solana transfer --url devnet --allow-unfunded-recipient <seller> 0.05
 *
 * - the 200p deposit in devnet tGBP for the payer:
 *
 *   spl-token transfer --url devnet --fund-recipient H9JAnSzaX66KioeboojT8Ng7Aw2xKLbNoCuNfWZjisYd 2 <payer>
 *
 * Both lines spend from the default Solana CLI wallet, so it needs devnet SOL
 * and devnet tGBP. https://faucet.solana.com sends devnet SOL.
 *
 * Set SOLANA_DEVNET_RPC_URL to use another devnet endpoint.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  type Signature,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from '@solana/kit'
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'

import { createSpendGuard } from '../../src/agent/guard.js'
import type { LedgerEntry } from '../../src/agent/ledger.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { formatAmount } from '../../src/amount.js'
import {
  openTgbpSolanaSession,
  TGBP_SOLANA_DEVNET,
  type TgbpSolanaSession,
} from '../../src/mpp/solana-session.js'
import { getBalance } from '../../src/solana/index.js'
import { penceToBaseUnits } from '../../src/x402/token.js'
import { sellerApp } from '../x402-seller/seller.js'

const token = TGBP_SOLANA_DEVNET
const mint = address(token.address)
const DEPOSIT_PENCE = 200
const UNIT_PENCE = 1
const UNITS = 150
const deposit = penceToBaseUnits(DEPOSIT_PENCE, token)
const paid = penceToBaseUnits(UNITS * UNIT_PENCE, token)
/** What the seller needs for the setup, open and close, in lamports, with room to spare. */
const SELLER_LAMPORTS = 50_000_000n
/**
 * The treasury owner baked into the devnet build of the payment-channels program. The
 * close's distribute instruction names its tGBP token account, so the seller creates it.
 */
const DEVNET_TREASURY_OWNER = address('4zTeC5mVqWLruDexgU2mV66p9t5vCA9JyiZqdGDUspap')
const RPC_URL = process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com'
const rpc = createSolanaRpc(RPC_URL)
const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function check(ok: boolean, message: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}

const tgbp = async (owner: string) => (await getBalance({ rpc, chain: token, owner })).amount
const sol = async (owner: Address) => (await rpc.getBalance(owner).send()).value

async function waitForFunding(payer: Address, seller: Address): Promise<void> {
  const amount = formatAmount(deposit, token.decimals)
  console.log(`Fund the seller ${seller} and the payer ${payer} on Solana devnet:`)
  console.log(
    `solana transfer --url devnet --allow-unfunded-recipient ${seller} ${formatAmount(SELLER_LAMPORTS, 9)}`,
  )
  console.log(
    `spl-token transfer --url devnet --fund-recipient ${token.address} ${amount} ${payer}`,
  )
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    try {
      const [lamports, held] = await Promise.all([sol(seller), tgbp(payer)])
      if (lamports >= SELLER_LAMPORTS && held >= deposit) return
    } catch (error) {
      console.warn('Balance read failed; polling again', error)
    }
    await sleep(5_000)
  }
  throw new Error('the seller and the payer were not funded within 15 minutes')
}

/** Polls until `signature` is confirmed; resolves false if it failed or never confirmed. */
async function confirmed(signature: string): Promise<boolean> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const [status] = (await rpc.getSignatureStatuses([signature as Signature]).send()).value
    if (status?.err) return false
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') {
      return true
    }
    await sleep(1_500)
  }
  return false
}

/** Creates the tGBP token accounts the session needs and that do not exist yet. The seller pays. */
async function createTokenAccounts(seller: KeyPairSigner): Promise<void> {
  const instructions: Instruction[] = []
  for (const owner of [seller.address, DEVNET_TREASURY_OWNER]) {
    const [account] = await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    })
    if ((await rpc.getAccountInfo(account, { encoding: 'base64' }).send()).value !== null) continue
    instructions.push(
      getCreateAssociatedTokenIdempotentInstruction({ payer: seller, ata: account, owner, mint }),
    )
  }
  if (instructions.length === 0) return
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(seller, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  )
  const signed = await signTransactionMessageWithSigners(message)
  const signature = await rpc
    .sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64' })
    .send()
  if (!(await confirmed(signature))) throw new Error(`creating token accounts failed: ${signature}`)
  console.log(`Token accounts created: ${explorer(signature)}`)
}

async function main(): Promise<void> {
  const payer = await generateKeyPairSigner()
  const seller = await generateKeyPairSigner()
  console.log(`Payer (fresh key, this run only): ${payer.address}`)
  console.log(`Seller (fresh key, this run only): ${seller.address}`)
  await waitForFunding(payer.address, seller.address)
  check((await sol(payer.address)) === 0n, 'the payer holds 0 SOL')
  await createTokenAccounts(seller)
  const [payerBefore, sellerBefore] = await Promise.all([tgbp(payer.address), tgbp(seller.address)])

  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-mpp-session-demo-'))
  const app = sellerApp({
    payTo: seller.address,
    token,
    session: { seller, rpc, rpcUrl: RPC_URL, unitPence: UNIT_PENCE, capPence: DEPOSIT_PENCE },
  })
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/stream`

  // A spend policy for this run only: one session of the deposit at the local stream, today.
  const pounds = formatAmount(deposit, token.decimals)
  const policy: SpendPolicy = {
    version: 1,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    actions: ['x402'],
    chains: [token.chain],
    destinations: [seller.address],
    perTransferCap: pounds,
    dailyCap: pounds,
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: url, category: 'streams' }],
      categoryBudgets: { streams: pounds },
      paymentsPerMinute: 1,
    },
  }
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')

  // Both keys live only in memory, so a run that stops before the close strands the deposit.
  let open: TgbpSolanaSession | undefined
  let closedOnce = false
  try {
    const session = await openTgbpSolanaSession({
      url,
      signer: payer,
      // The demo stands in for the owner, who must approve the first payment to a service.
      guard: createSpendGuard({ policy, ledgerPath, approver: async () => true }),
      depositPence: DEPOSIT_PENCE,
      reason: 'a metered data stream',
      rpcUrl: RPC_URL,
    })
    open = session
    const openSignature = session.openSignature ?? ''
    console.log(`Session ${session.channelId} open: ${explorer(openSignature)}`)
    check(
      openSignature !== '' && (await confirmed(openSignature)),
      'the open transaction succeeded on Solana devnet',
    )

    let served = 0
    for (let unit = 1; unit <= UNITS; unit += 1) {
      const response = await session.next()
      if (response.ok) served += 1
      else console.log(`Unit ${unit}: ${response.status}`, await response.text())
    }
    check(served === UNITS, `the seller served ${UNITS} units, one voucher each`)
    check(session.spent === paid, `the vouchers total ${UNITS * UNIT_PENCE}p`)

    const closed = await session.close()
    closedOnce = true
    console.log(`Session closed: ${explorer(closed.signature)}`)
    check(
      closed.ledgerError === undefined,
      `the spend ledger recorded the close${closed.ledgerError ? ` (${closed.ledgerError.message})` : ''}`,
    )
    check(await confirmed(closed.signature), 'the close transaction succeeded on Solana devnet')
    check(
      closed.refunded === deposit - paid,
      `the close returns ${formatAmount(closed.refunded, token.decimals - 2)}p of the deposit`,
    )

    await sleep(3_000)
    const touched = await rpc
      .getSignaturesForAddress(address(session.channelId), { commitment: 'confirmed' })
      .send()
    const signatures = touched.map(({ signature }) => String(signature)).sort()
    check(
      JSON.stringify(signatures) === JSON.stringify([openSignature, closed.signature].sort()),
      `exactly two transactions touched the channel: the open and the close (${touched.length} found)`,
    )
    check(
      touched.every(({ err }) => err === null),
      'both transactions succeeded',
    )
    check(
      payerBefore - (await tgbp(payer.address)) === paid,
      `the payer's tGBP fell by exactly ${UNITS * UNIT_PENCE}p, the units paid`,
    )
    check(
      (await tgbp(seller.address)) - sellerBefore === paid,
      `the seller received ${UNITS * UNIT_PENCE}p`,
    )
    check(
      (await sol(payer.address)) === 0n,
      'the payer still holds 0 SOL: the seller paid the fees',
    )

    const entries = (await readFile(ledgerPath, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as LedgerEntry)
    check(
      entries.length === 2 &&
        entries[0]?.session === session.channelId &&
        entries[0]?.amount === pounds &&
        entries[1]?.session === session.channelId &&
        entries[1]?.amount === '0' &&
        entries[1]?.record === 'session-closed' &&
        entries[1]?.sessionSpent === formatAmount(paid, token.decimals),
      'the spend ledger holds the deposit entry and the close record with the final spend',
    )
    console.log(`Open:  ${explorer(openSignature)}`)
    console.log(`Close: ${explorer(closed.signature)}`)
  } finally {
    if (open !== undefined && !closedOnce) {
      // Close what was opened, so the deposit less the units paid returns to the payer.
      await open.close().then(
        (closed) => console.log(`Closed session ${open?.channelId}: ${explorer(closed.signature)}`),
        (error: unknown) => console.error(`Could not close session ${open?.channelId}:`, error),
      )
    }
    server.closeAllConnections()
    server.close()
    // A failed clean-up must not hide the error that ended the run.
    await rm(ledgerDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Could not remove ${ledgerDir}:`, error)
    })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
