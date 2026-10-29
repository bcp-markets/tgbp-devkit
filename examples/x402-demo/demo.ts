/**
 * An agent pays 5p of test tGBP for an API call over x402 (or MPP) on Base Sepolia,
 * from a wallet that holds no ETH. The API is the example seller in
 * `examples/x402-seller`, run in this process. This is also the end-to-end
 * test of `@bcptechnologies/tgbp-kit/x402`: it exits 1 if any check fails.
 *
 *   pnpm x402:demo --fund-from <foundry keystore account>
 *   pnpm x402:demo --pay-to <address>        # fund the printed payer yourself
 *   pnpm x402:demo --pay-to <address> --mcp  # pay through the MCP server's tgbp_x402_pay
 *   pnpm x402:demo --pay-to <address> --mpp  # pay over MPP with the custom `tgbp` method
 *   pnpm x402:demo --pay-to <address> --faucet  # the test tGBP faucet funds the payer
 *   pnpm x402:demo --pay-to <address> --faucet --scheme upto  # pay for usage, up to 5p
 *
 * The payer is a fresh key made in memory for this run and never written down.
 * With `--fund-from`, `cast` sends it the price from that keystore (it asks for
 * the keystore password) and the payment goes back to the same address.
 *
 * With `--scheme upto` the agent signs for at most 5p and buys 3 data rows at
 * 1p each from the seller's metered route, so 3p settles.
 *
 * On Base mainnet, with real tGBP, it pays through the facilitator you name;
 * set BASE_RPC_URL, and X402_FACILITATOR_TOKEN if the facilitator needs one:
 *
 *   pnpm x402:demo --chain base --pence 1 --facilitator <url> --fund-from <account>
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { Receipt } from 'mppx'
import { Mppx } from 'mppx/client'
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  isHash,
  parseEventLogs,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'

import { createSpendGuard } from '../../src/agent/guard.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { formatAmount } from '../../src/amount.js'
import { tgbpAbi } from '../../src/evm/abi.js'
import { requestTestTgbp } from '../../src/faucet/index.js'
import { createTgbpMcpServer } from '../../src/mcp/server.js'
import { getEvmToken } from '../../src/registry/index.js'
import { createTgbpPaymentFetch } from '../../src/x402/client.js'
import { penceToBaseUnits } from '../../src/x402/server.js'
import { retryPendingMpp, tgbpMppClientMethod } from '../x402-seller/mpp.js'
import { QUOTE_PENCE, sellerApp } from '../x402-seller/seller.js'

const { values } = parseArgs({
  options: {
    'fund-from': { type: 'string' },
    'pay-to': { type: 'string' },
    mcp: { type: 'boolean' },
    mpp: { type: 'boolean' },
    faucet: { type: 'boolean' },
    chain: { type: 'string', default: 'base-sepolia' },
    pence: { type: 'string', default: String(QUOTE_PENCE) },
    facilitator: { type: 'string' },
    scheme: { type: 'string', default: 'exact' },
    rows: { type: 'string', default: '3' },
  },
})

if (values.chain !== 'base' && values.chain !== 'base-sepolia') {
  throw new Error('--chain must be base or base-sepolia')
}
const mainnet = values.chain === 'base'
if (mainnet && values.mcp) throw new Error('--mcp runs on Base Sepolia only')
if (mainnet && values.mpp) throw new Error('--mpp runs on Base Sepolia only')
if (values.mcp && values.mpp) throw new Error('pass --mcp or --mpp, not both')
if (mainnet && values.faucet) throw new Error('--faucet runs on Base Sepolia only')
if (values.faucet && values['fund-from'] !== undefined) {
  throw new Error('pass --faucet or --fund-from, not both')
}
if (values.scheme !== 'exact' && values.scheme !== 'upto') {
  throw new Error('--scheme must be exact or upto')
}
const upto = values.scheme === 'upto'
if (upto && values.mcp) throw new Error('--mcp pays the exact scheme only')
if (upto && values.mpp) throw new Error('--mpp pays the exact scheme only')
const PENCE = Number(values.pence)
const token = getEvmToken(values.chain)
/** What the payer signs for: the price, or under upto the most the call can cost. */
const price = penceToBaseUnits(PENCE, token)
/** Under upto, the seller charges 1p a row, at most PENCE rows. */
const ROWS = Number(values.rows)
if (upto && !(Number.isSafeInteger(ROWS) && ROWS > 0 && ROWS <= PENCE)) {
  throw new Error(`--rows must be a whole number from 1 to --pence (${PENCE})`)
}
/** What the payer is charged. */
const charge = upto ? penceToBaseUnits(ROWS, token) : price
const CHARGE_PENCE = upto ? ROWS : PENCE
const path = upto ? `/metered?rows=${ROWS}` : '/quote'
const tgbp = mainnet ? 'tGBP' : 'test tGBP'
const chainName = mainnet ? 'Base' : 'Base Sepolia'
const rpcUrl = mainnet
  ? process.env.BASE_RPC_URL
  : (process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org')
if (!rpcUrl) throw new Error('set BASE_RPC_URL to a Base mainnet RPC endpoint')

// No `chain`: Base's OP-stack formatters give a client type the kit's `PublicClient` does not accept, and reads need none.
const publicClient = createPublicClient({ transport: http(rpcUrl) })
const account = privateKeyToAccount(generatePrivateKey())
const walletClient = createWalletClient({
  chain: mainnet ? base : baseSepolia,
  transport: http(rpcUrl),
  account,
})
const tgbpBalance = (owner: `0x${string}`) =>
  publicClient.readContract({
    address: token.address,
    abi: tgbpAbi,
    functionName: 'balanceOf',
    args: [owner],
  })

function check(ok: boolean, message: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}

/** The facilitator named by `--facilitator`, sending X402_FACILITATOR_TOKEN as its bearer token. */
function facilitatorClient(): HTTPFacilitatorClient | undefined {
  if (values.facilitator === undefined) return undefined
  const secret = process.env.X402_FACILITATOR_TOKEN
  const headers: Record<string, string> = secret ? { Authorization: `Bearer ${secret}` } : {}
  return new HTTPFacilitatorClient({
    url: values.facilitator,
    createAuthHeaders: async () => ({ verify: headers, settle: headers, supported: {} }),
  })
}

/** Sends the payer the price with `cast`, and returns the sender's address. */
async function fundWithCast(keystoreAccount: string): Promise<`0x${string}`> {
  const args = [
    'send',
    token.address,
    'transfer(address,uint256)',
    account.address,
    price.toString(),
    '--account',
    keystoreAccount,
    '--json',
  ]
  // stdin and stderr stay on the terminal, so cast can ask for the keystore password.
  // The RPC URL goes in the environment, so a URL with an API key stays out of `ps`.
  const child = spawn('cast', args, {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: { ...process.env, ETH_RPC_URL: rpcUrl },
  })
  let stdout = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  if (code !== 0) throw new Error(`cast send failed (exit ${code ?? 'signal'})`)
  let receipt: { status?: unknown; from?: unknown; transactionHash?: unknown }
  try {
    receipt = JSON.parse(stdout)
  } catch (cause) {
    throw new Error(
      `cast send printed no JSON receipt; check the payer before re-running:\n${stdout}`,
      {
        cause,
      },
    )
  }
  console.log(`Funding transaction: ${token.explorerUrl}/tx/${String(receipt.transactionHash)}`)
  if (receipt.status !== '0x1') throw new Error('the funding transaction failed')
  if (typeof receipt.from !== 'string' || !isAddress(receipt.from)) {
    throw new Error(`cast send reported no sender: ${stdout}`)
  }
  return getAddress(receipt.from)
}

async function waitForFunding(): Promise<void> {
  if (values.faucet) {
    const drip = await requestTestTgbp({ address: account.address })
    console.log(`Faucet sent ${drip.amount} ${tgbp}: ${drip.explorerUrl}`)
  } else {
    console.log(`Send ${formatAmount(price, token.decimals)} ${tgbp} to ${account.address}`)
    if (!mainnet) console.log(`  npx -p @bcptechnologies/tgbp-kit tgbp-faucet ${account.address}`)
  }
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    try {
      if ((await tgbpBalance(account.address)) >= price) return
    } catch (error) {
      console.warn('Balance read failed; polling again', error)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new Error('the payer was not funded within 15 minutes')
}

interface Paid {
  status: number
  body: string
  hash: string | undefined
  /** The amount the client reports it paid, in base units, when it reports one. */
  amount?: bigint
}

/** The demo stands in for the owner, who must approve the first payment to a service. */
async function approveFirstPayment(): Promise<boolean> {
  console.log('Approving the first payment to the quote service')
  return true
}

/**
 * Pays for `url` with the payment fetch, with `--mcp` through the MCP server's `tgbp_x402_pay`,
 * or with `--mpp` over MPP: the mppx client answers the seller's `tgbp` challenge.
 */
async function payFor(url: string, policy: SpendPolicy, ledgerPath: string): Promise<Paid> {
  const reason = upto ? `${ROWS} data rows` : 'a sterling quote'
  if (values.mpp) {
    const { fetch: mppFetch } = Mppx.create({
      methods: [tgbpMppClientMethod({ publicClient, walletClient, token, maxAmount: price })],
      // A pending settlement answers 503: resend the same credential, never pay again.
      fetch: retryPendingMpp(),
      polyfill: false,
    })
    const response = await mppFetch(url)
    const receipt = response.headers.has('Payment-Receipt')
      ? Receipt.fromResponse(response)
      : undefined
    if (receipt) console.log('Payment-Receipt:', JSON.stringify(receipt))
    return { status: response.status, body: await response.text(), hash: receipt?.reference }
  }
  if (!values.mcp) {
    const pay = createTgbpPaymentFetch({
      publicClient,
      walletClient,
      token,
      maxPencePerRequest: PENCE,
      guard: createSpendGuard({ policy, ledgerPath, approver: approveFirstPayment }),
    })
    const { response, settlement, amount } = await pay(url, undefined, { reason })
    return {
      status: response.status,
      body: await response.text(),
      hash: settlement?.transaction,
      amount,
    }
  }
  const server = createTgbpMcpServer({
    policy,
    ledgerPath,
    evm: () => ({ publicClient, walletClient }),
  })
  // The server asks the owner through the MCP client before the first payment to a service.
  const client = new Client(
    { name: 'x402-demo', version: '0' },
    { capabilities: { elicitation: {} } },
  )
  client.setRequestHandler('elicitation/create', async () => ({
    action: 'accept',
    content: { approve: await approveFirstPayment() },
  }))
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  try {
    const result = await client.callTool({
      name: 'tgbp_x402_pay',
      arguments: { url, maxPence: PENCE, reason },
    })
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
    if (result.isError) throw new Error(`tgbp_x402_pay failed: ${text}`)
    const paid = JSON.parse(text) as {
      status: number
      body: string
      paid?: { transaction?: string }
    }
    console.log('tgbp_x402_pay result:', text)
    return { status: paid.status, body: paid.body, hash: paid.paid?.transaction }
  } finally {
    await client.close()
  }
}

async function main(): Promise<void> {
  const fundFrom = values['fund-from']
  const payToArg = values['pay-to']
  if (fundFrom !== undefined && payToArg !== undefined) {
    throw new Error('pass --fund-from or --pay-to, not both')
  }
  if (fundFrom === undefined && (payToArg === undefined || !isAddress(payToArg))) {
    throw new Error('pass --fund-from <keystore account>, or --pay-to <address>')
  }
  console.log(`Payer (fresh key, this run only): ${account.address}`)
  check((await publicClient.getBalance({ address: account.address })) === 0n, 'payer holds 0 ETH')

  const payTo =
    fundFrom === undefined ? getAddress(payToArg as string) : await fundWithCast(fundFrom)
  if (fundFrom === undefined) await waitForFunding()
  const payerBefore = await tgbpBalance(account.address)

  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-x402-demo-'))
  const app = sellerApp({ payTo, token, facilitator: facilitatorClient(), pence: PENCE })
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const { port } = server.address() as AddressInfo

  // A spend policy for this run only: one x402 payment of the price to the local quote service, today.
  const policy: SpendPolicy = {
    version: 1,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    actions: ['x402'],
    chains: [token.chain],
    destinations: [payTo],
    perTransferCap: formatAmount(price, token.decimals),
    dailyCap: formatAmount(price, token.decimals),
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: `http://127.0.0.1:${port}${path.split('?')[0]}`, category: 'quotes' }],
      categoryBudgets: { quotes: formatAmount(price, token.decimals) },
      paymentsPerMinute: 1,
    },
  }
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')

  try {
    const { status, body, hash, amount } = await payFor(
      `http://127.0.0.1:${port}${path}`,
      policy,
      ledgerPath,
    )
    console.log(`Settlement: ${token.explorerUrl}/tx/${hash}`)
    console.log(`API response ${status}:`, body)
    check(status === 200, 'the paid request got the API response')
    if (hash === undefined || !isHash(hash)) {
      check(false, 'the facilitator reported a transaction hash')
      return
    }

    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    check(receipt.status === 'success', `the settlement transaction succeeded on ${chainName}`)
    const transfers = parseEventLogs({ abi: tgbpAbi, eventName: 'Transfer', logs: receipt.logs })
    check(
      transfers.some(
        (log) =>
          getAddress(log.address) === getAddress(token.address) &&
          log.args.from === account.address &&
          log.args.to === payTo &&
          log.args.value === charge,
      ),
      `the settlement moved exactly ${CHARGE_PENCE}p of tGBP from the payer to ${payTo}`,
    )
    check(
      payerBefore - (await tgbpBalance(account.address)) === charge,
      upto
        ? `the payer paid ${CHARGE_PENCE}p for ${ROWS} rows, once, of the ${PENCE}p it signed for`
        : `the payer paid ${PENCE}p, once`,
    )
    if (upto) check(amount === charge, `the client reports paying ${CHARGE_PENCE}p`)
    check(
      (await publicClient.getBalance({ address: account.address })) === 0n,
      'the payer still holds 0 ETH: the facilitator paid the gas',
    )
    // The mppx client pays without the kit's spend guard, so only the x402 paths fill the ledger.
    if (!values.mpp) {
      check(
        (await createSpendGuard({ policy, ledgerPath }).budget()).remaining === '0',
        upto
          ? `the spend ledger counted the ${PENCE}p maximum against the daily cap`
          : 'the spend ledger counted the payment against the daily cap',
      )
    }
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
