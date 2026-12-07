/**
 * An agent pays 5p of test tGBP for an API call over x402 on Solana devnet,
 * from a wallet that holds no SOL: the x402.org facilitator pays the fee. The
 * API is the example seller in `examples/x402-seller`, run in this process.
 * This is the end-to-end test of the kit's Solana x402: it exits 1 if any
 * check fails.
 *
 *   pnpm x402:solana-demo --pay-to <devnet wallet that holds a tGBP token account>
 *
 * The payer is a fresh key made in memory for this run and never written down.
 * The demo prints its address and waits up to 15 minutes for 5p of devnet tGBP,
 * for example from the payee's own wallet:
 *
 *   spl-token transfer --url devnet --fund-recipient H9JAnSzaX66KioeboojT8Ng7Aw2xKLbNoCuNfWZjisYd 0.05 <payer>
 *
 * Set SOLANA_DEVNET_RPC_URL to use another devnet endpoint.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { address, createSolanaRpc, generateKeyPairSigner, type Signature } from '@solana/kit'
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'

import { createSpendGuard } from '../../src/agent/guard.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { formatAmount } from '../../src/amount.js'
import { getBalance } from '../../src/solana/index.js'
import { createTgbpSolanaPaymentFetch, TGBP_SOLANA_DEVNET } from '../../src/x402/client.js'
import { penceToBaseUnits } from '../../src/x402/server.js'
import { QUOTE_PENCE, sellerApp } from '../x402-seller/seller.js'

const { values } = parseArgs({ options: { 'pay-to': { type: 'string' } } })

const token = TGBP_SOLANA_DEVNET
const price = penceToBaseUnits(QUOTE_PENCE, token)
const rpc = createSolanaRpc(process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com')
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'

function check(ok: boolean, message: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}

const balance = async (owner: string) => (await getBalance({ rpc, chain: token, owner })).amount

async function waitForFunding(payer: string): Promise<void> {
  console.log(`Send ${formatAmount(price, token.decimals)} test tGBP on Solana devnet to ${payer}`)
  console.log(
    `  spl-token transfer --url devnet --fund-recipient ${token.address} ${formatAmount(price, token.decimals)} ${payer}`,
  )
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    try {
      if ((await balance(payer)) >= price) return
    } catch (error) {
      console.warn('Balance read failed; polling again', error)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new Error('the payer was not funded within 15 minutes')
}

/** The settled transaction's instructions, by program, and its fee payer. */
async function settled(signature: Signature) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const transaction = await rpc
      .getTransaction(signature, {
        commitment: 'confirmed',
        encoding: 'jsonParsed',
        maxSupportedTransactionVersion: 0,
      })
      .send()
    if (transaction) {
      const { accountKeys, instructions } = transaction.transaction.message
      return {
        ok: transaction.meta?.err === null,
        feePayer: String(accountKeys[0]?.pubkey),
        programs: instructions.map((ix) => String(ix.programId)),
        transfer: instructions.find(
          (ix) => 'parsed' in ix && (ix.parsed as { type?: string }).type === 'transferChecked',
        ) as
          | { parsed: { info: { tokenAmount: { amount: string }; authority: string } } }
          | undefined,
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500))
  }
  return undefined
}

async function main(): Promise<void> {
  const payTo = values['pay-to']
  if (payTo === undefined) throw new Error('pass --pay-to <devnet wallet address>')
  const payee = address(payTo)
  // The facilitator does not create the payee's token account, so check it before asking for funds.
  const [payeeAccount] = await findAssociatedTokenPda({
    owner: payee,
    mint: address(token.address),
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  })
  if ((await rpc.getAccountInfo(payeeAccount, { encoding: 'base64' }).send()).value === null) {
    throw new Error(
      `${payTo} has no tGBP token account on Solana devnet; pass a wallet that holds tGBP`,
    )
  }

  const payer = await generateKeyPairSigner()
  console.log(`Payer (fresh key, this run only): ${payer.address}`)
  check((await rpc.getBalance(payer.address).send()).value === 0n, 'payer holds 0 SOL')
  await waitForFunding(payer.address)
  const [payerBefore, payeeBefore] = await Promise.all([balance(payer.address), balance(payee)])

  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-x402-solana-demo-'))
  const app = sellerApp({ payTo: payee, token })
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/quote`

  // A spend policy for this run only: one x402 payment of the price to the local quote service, today.
  const policy: SpendPolicy = {
    version: 1,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    actions: ['x402'],
    chains: [token.chain],
    destinations: [payee],
    perTransferCap: formatAmount(price, token.decimals),
    dailyCap: formatAmount(price, token.decimals),
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: url, category: 'quotes' }],
      categoryBudgets: { quotes: formatAmount(price, token.decimals) },
      paymentsPerMinute: 1,
    },
  }
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')

  try {
    const pay = createTgbpSolanaPaymentFetch({
      rpc,
      signer: payer,
      maxPencePerRequest: QUOTE_PENCE,
      // The demo stands in for the owner, who must approve the first payment to a service.
      guard: createSpendGuard({ policy, ledgerPath, approver: async () => true }),
    })
    const { response, settlement } = await pay(url, undefined, { reason: 'a sterling quote' })
    console.log(`API response ${response.status}:`, await response.text())
    check(response.status === 200, 'the paid request got the API response')
    if (!settlement?.transaction) {
      check(false, 'the facilitator reported a transaction signature')
      return
    }
    const signature = settlement.transaction as Signature
    console.log(`Settlement: https://explorer.solana.com/tx/${signature}?cluster=devnet`)

    const tx = await settled(signature)
    check(tx?.ok === true, 'the settlement transaction succeeded on Solana devnet')
    check(
      tx?.feePayer !== undefined && tx.feePayer !== payer.address,
      `the facilitator paid the fee (fee payer ${tx?.feePayer})`,
    )
    check(
      JSON.stringify(tx?.programs) ===
        JSON.stringify([COMPUTE_BUDGET, COMPUTE_BUDGET, TOKEN_PROGRAM]),
      'the transaction holds two compute-budget instructions and one token transfer',
    )
    check(!tx?.programs.includes(MEMO), 'the transaction holds no memo')
    check(
      tx?.transfer?.parsed.info.tokenAmount.amount === price.toString() &&
        tx.transfer.parsed.info.authority === payer.address,
      `the transfer moved exactly ${QUOTE_PENCE}p of tGBP from the payer`,
    )
    check(
      payerBefore - (await balance(payer.address)) === price,
      `the payer paid ${QUOTE_PENCE}p, once`,
    )
    check((await balance(payee)) - payeeBefore === price, `${payTo} received ${QUOTE_PENCE}p`)
    check(
      (await rpc.getBalance(payer.address).send()).value === 0n,
      'the payer still holds 0 SOL: the facilitator paid the fee',
    )
    check(
      (await createSpendGuard({ policy, ledgerPath }).budget()).remaining === '0',
      'the spend ledger counted the payment against the daily cap',
    )
  } finally {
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
