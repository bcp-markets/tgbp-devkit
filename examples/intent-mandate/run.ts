/**
 * One approval covers a task: a person signs one open AP2 v0.2 Payment Mandate (what AP2 v0.1
 * called an Intent Mandate) for 15p, and an agent pays three 5p x402 calls under it on Base
 * Sepolia. The spend guard refuses a fourth payment over the mandate's budget before signing it,
 * even after a restart. It exits 1 if any check fails.
 *
 *   pnpm agent:intent-mandate --pay-to <address>
 *   pnpm agent:intent-mandate --pay-to <address> --fund-from <foundry keystore account>
 *
 * The payer is a fresh key made in memory for this run. The test tGBP faucet funds it, or with
 * `--fund-from`, `cast` sends it 20p from that keystore (it asks for the keystore password). The
 * x402.org facilitator pays the gas. The person's mandate key is a throwaway P-256 key, made in
 * memory too. The log goes to stdout and to `base-sepolia-run.log` beside this file, or `--log`.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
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
import { baseSepolia } from 'viem/chains'

import { createSpendGuard } from '../../src/agent/guard.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { formatAmount } from '../../src/amount.js'
import { isTgbpKitError } from '../../src/errors.js'
import { tgbpAbi } from '../../src/evm/abi.js'
import { requestTestTgbp } from '../../src/faucet/index.js'
import { getEvmToken } from '../../src/registry/index.js'
import { createTgbpPaymentFetch } from '../../src/x402/client.js'
import { penceToBaseUnits } from '../../src/x402/server.js'
// The person's wallet: the helpers the tests sign AP2 v0.2 mandates with.
import {
  mandateHash,
  openCheckout,
  openPayment,
  rootMandate,
  testKey,
} from '../../test/ap2-fakes.js'
import { sellerApp } from '../x402-seller/seller.js'

const { values } = parseArgs({
  options: {
    'pay-to': { type: 'string' },
    'fund-from': { type: 'string' },
    log: { type: 'string', default: join(import.meta.dirname, 'base-sepolia-run.log') },
  },
})

const PENCE = 5
const PAYMENTS = 3
const BUDGET_POUNDS = 0.15
const token = getEvmToken('base-sepolia')
const price = penceToBaseUnits(PENCE, token)
const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org'
const logPath = values.log as string

// No `chain`: Base's OP-stack formatters give a client type the kit's `PublicClient` does not accept, and reads need none.
const publicClient = createPublicClient({ transport: http(rpcUrl) })
const account = privateKeyToAccount(generatePrivateKey())
const walletClient = createWalletClient({ chain: baseSepolia, transport: http(rpcUrl), account })
const tgbpBalance = (owner: `0x${string}`) =>
  publicClient.readContract({
    address: token.address,
    abi: tgbpAbi,
    functionName: 'balanceOf',
    args: [owner],
  })

/** Logs to stdout and the log file. An RPC URL can carry an API key, and the log is published. */
function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line.replaceAll(rpcUrl, '<rpc url>')}`
  console.log(stamped)
  appendFileSync(logPath, `${stamped}\n`)
}

function check(ok: boolean, message: string): void {
  log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}

async function waitForFunding(): Promise<void> {
  const fundFrom = values['fund-from']
  if (fundFrom === undefined) {
    const drip = await requestTestTgbp({ address: account.address }).catch((cause: unknown) => {
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`${reason} Or rerun with --fund-from <foundry keystore account>.`, { cause })
    })
    log(`Faucet sent ${drip.amount} test tGBP: ${drip.explorerUrl}`)
  } else {
    // A value starting with "-" would reach cast as an option.
    if (fundFrom.startsWith('-')) throw new Error('--fund-from takes a keystore account name')
    // stdin and stderr stay on the terminal, so cast can ask for the keystore password. The RPC
    // URL goes in the environment, so a URL with an API key stays out of `ps`.
    const sent = execFileSync(
      'cast',
      [
        'send',
        token.address,
        'transfer(address,uint256)',
        account.address,
        String(price * BigInt(PAYMENTS + 1)),
        '--chain',
        String(baseSepolia.id),
        '--account',
        fundFrom,
        '--json',
      ],
      { stdio: ['inherit', 'pipe', 'inherit'], env: { ...process.env, ETH_RPC_URL: rpcUrl } },
    )
    let receipt: { status?: unknown; transactionHash?: unknown }
    try {
      receipt = JSON.parse(sent.toString())
    } catch (cause) {
      throw new Error(`cast send printed no JSON receipt; check the payer before re-running`, {
        cause,
      })
    }
    log(`Funding transaction: ${token.explorerUrl}/tx/${String(receipt.transactionHash)}`)
    if (receipt.status !== '0x1') throw new Error('the funding transaction failed')
  }
  const deadline = Date.now() + 15 * 60_000
  while (Date.now() < deadline) {
    try {
      if ((await tgbpBalance(account.address)) >= price * BigInt(PAYMENTS + 1)) return
    } catch (error) {
      log(`Balance read failed; polling again: ${String(error)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  throw new Error('the payer was not funded within 15 minutes')
}

async function main(): Promise<void> {
  writeFileSync(logPath, '')
  const payToArg = values['pay-to']
  if (payToArg === undefined || !isAddress(payToArg)) throw new Error('pass --pay-to <address>')
  const payTo = getAddress(payToArg)
  if ((await publicClient.getChainId()) !== baseSepolia.id) {
    throw new Error('the RPC is not on Base Sepolia: check BASE_SEPOLIA_RPC_URL')
  }
  log(`Payer (fresh key, this run only): ${account.address}; payee ${payTo}; Base Sepolia`)
  await waitForFunding()
  const payerBefore = await tgbpBalance(account.address)

  // The person approves the task once: up to 15p, to this payee only, as often as the agent
  // needs, for the next 15 minutes.
  const person = testKey('person-1')
  const agentKey = testKey()
  const exp = Math.floor(Date.now() / 1000) + 15 * 60
  const checkout = rootMandate(openCheckout(payTo, agentKey), person)
  const payment = rootMandate(
    openPayment(
      payTo,
      agentKey,
      [
        { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND' },
        { type: 'payment.budget', currency: 'GBP', max: BUDGET_POUNDS },
      ],
      { exp },
      mandateHash(checkout),
    ),
    person,
  )
  const mandate = [payment, checkout]
  log(
    `The person signs one open Payment Mandate: budget £${BUDGET_POUNDS.toFixed(2)}, payee ${payTo}, ` +
      `expires ${new Date(exp * 1000).toISOString()}`,
  )

  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-intent-mandate-'))
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')
  const app = sellerApp({ payTo, token, pence: PENCE })
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/quote`

  // The owner's spend policy, roomier than the mandate, so the mandate is what refuses.
  const policy: SpendPolicy = {
    version: 1,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    actions: ['x402'],
    chains: [token.chain],
    destinations: [payTo],
    perTransferCap: formatAmount(price, token.decimals),
    dailyCap: '1.00',
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: url, category: 'quotes' }],
      categoryBudgets: { quotes: '1.00' },
      paymentsPerMinute: 10,
    },
    mandates: { keys: [person.jwk] },
  }
  // A new guard is a restart: it knows only what the spend ledger holds.
  let ownerAsked = 0
  const startAgent = () =>
    createTgbpPaymentFetch({
      publicClient,
      walletClient,
      token,
      maxPencePerRequest: PENCE,
      guard: createSpendGuard({
        policy,
        ledgerPath,
        // The mandate names the payee, so it approves the first payment and the owner is never asked.
        approver: async () => {
          ownerAsked++
          log('The guard asked the owner, which the mandate should have made unnecessary')
          return false
        },
      }),
    })

  try {
    let pay = startAgent()
    for (let n = 1; n <= PAYMENTS; n++) {
      const { response, settlement } = await pay(url, undefined, {
        reason: `quote ${n} of the task`,
        mandate,
      })
      const hash = settlement?.transaction
      log(`Payment ${n}: API ${response.status}; settlement ${token.explorerUrl}/tx/${hash}`)
      await response.text()
      check(response.status === 200, `payment ${n} got the API response`)
      if (hash === undefined || !isHash(hash)) {
        throw new Error(`payment ${n}: the facilitator reported no transaction hash`)
      }
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      const transfers = parseEventLogs({ abi: tgbpAbi, eventName: 'Transfer', logs: receipt.logs })
      check(
        receipt.status === 'success' &&
          transfers.some(
            (event) =>
              getAddress(event.address) === getAddress(token.address) &&
              event.args.from === account.address &&
              event.args.to === payTo &&
              event.args.value === price,
          ),
        `payment ${n} moved exactly ${PENCE}p of test tGBP to ${payTo} in block ${receipt.blockNumber}`,
      )
    }

    check(ownerAsked === 0, 'the mandate approved the first payment: the owner was never asked')

    log('The agent restarts: a new spend guard on the same ledger')
    pay = startAgent()
    try {
      await pay(url, undefined, { reason: 'quote 4 of the task', mandate })
      check(false, 'the fourth payment was refused')
    } catch (error) {
      if (!isTgbpKitError(error, 'SPEND_POLICY_DENIED')) throw error
      log(`Payment 4 refused: ${error.message}`)
      log(`  rule ${String(error.details.rule)}, constraint ${String(error.details.constraint)}`)
      check(
        error.details.rule === 'mandate' && error.details.constraint === 'payment.budget',
        "the fourth payment was refused by the mandate's budget",
      )
    }
    check(
      payerBefore - (await tgbpBalance(account.address)) === price * BigInt(PAYMENTS),
      `the payer paid ${PAYMENTS * PENCE}p in all: the fourth payment never settled`,
    )
    log(process.exitCode ? 'FAILED' : 'ALL PASS')
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(ledgerDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Could not remove ${ledgerDir}:`, error)
    })
  }
}

main().catch((error: unknown) => {
  process.exitCode = 1
  const code = isTgbpKitError(error) ? `${error.code} ${JSON.stringify(error.details)} ` : ''
  const message = `ERROR ${code}${error instanceof Error ? error.message : String(error)}`
  try {
    log(message)
  } catch {
    // The log file itself failed, so stdout is all that is left.
    console.error(message)
  }
})
