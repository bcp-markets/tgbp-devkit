/**
 * An agent pays a USDC-priced x402 endpoint on Base mainnet from a tGBP balance: the client swaps
 * tGBP to USDC through the swap service, then pays the seller in USDC. Every cap in the run's spend
 * policy is £1, and the spend ledger persists between runs, so the runs of one day cannot spend more
 * than that together. It writes a run log beside this file, whether the payment succeeds or fails,
 * with the swap's deposit transaction, the seller's settlement transaction and how long the swap
 * took.
 *
 *   pnpm x402:usdc-swap --url <USDC-priced x402 endpoint> --pay-to <the seller's payTo address>
 *     [--ledger <spend ledger path>]
 *
 * The ledger defaults to `ledger.jsonl` beside this file. Keep it: a swap a run left open is
 * settled by the next run before it starts another, and only the ledger remembers it.
 *
 * Environment:
 *   BASE_RPC_URL       a Base mainnet RPC endpoint
 *   PAYER_PRIVATE_KEY  the payer's key. The payer holds tGBP and a little ETH on Base, and its
 *                      address is in the swap account's approved address book
 *   TGBP_API_KEY       the swap service API key
 */
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createPublicClient, createWalletClient, getAddress, http, isAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'

import { createSpendGuard } from '../../src/agent/guard.js'
import { type LedgerEntry, SpendLedger } from '../../src/agent/ledger.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { createTgbpSwapClient } from '../../src/api/swap.js'
import { isTgbpKitError } from '../../src/errors.js'
import { getEvmToken } from '../../src/registry/index.js'
import { createTgbpPaymentFetch, type TgbpPaidResponse } from '../../src/x402/client.js'

const here = dirname(fileURLToPath(import.meta.url))

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    'pay-to': { type: 'string' },
    ledger: { type: 'string', default: join(here, 'ledger.jsonl') },
    reason: { type: 'string', default: 'a USDC-priced API call' },
  },
})

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`set ${name}`)
  return value
}

/** `url` without its query or fragment, which may carry secrets, for the console and the log. */
function shown(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

if (values.url === undefined) throw new Error('pass --url <USDC-priced x402 endpoint>')
const url: string = values.url
const payToArg = values['pay-to']
if (payToArg === undefined || !isAddress(payToArg)) {
  throw new Error("pass --pay-to <the seller's payTo address>")
}
const payTo = getAddress(payToArg)
const ledgerPath = values.ledger
const rpcUrl = required('BASE_RPC_URL')
const token = getEvmToken('base')
const account = privateKeyToAccount(required('PAYER_PRIVATE_KEY') as `0x${string}`)

// No `chain`: Base's OP-stack formatters give a client type the kit's `PublicClient` does not accept, and reads need none.
const publicClient = createPublicClient({ transport: http(rpcUrl) })
const walletClient = createWalletClient({ chain: base, transport: http(rpcUrl), account })

/** One payment to the seller and the swap that funds it, at most £1 each and £1 in all, today. */
const policy: SpendPolicy = {
  version: 1,
  expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  actions: ['x402', 'swap'],
  chains: [token.chain],
  // The swap leg's destination is the payer: the swap service pays the USDC back to it.
  destinations: [payTo, account.address],
  perTransferCap: '1',
  dailyCap: '1',
  redemptionApprovalAbove: '0',
  x402: {
    services: [{ match: shown(url), category: 'live-run' }],
    categoryBudgets: { 'live-run': '1' },
    paymentsPerMinute: 1,
    swapToUsdc: true,
  },
}

/** Seconds between two ledger timestamps. */
function secondsBetween(from: LedgerEntry, to: LedgerEntry): number {
  return Math.round((Date.parse(to.at) - Date.parse(from.at)) / 1000)
}

function txLink(hash: unknown): string {
  return typeof hash === 'string' && hash !== '' ? `${token.explorerUrl}/tx/${hash}` : 'none'
}

/** The run log's lines: what this run's ledger entries and its outcome say. */
function runLog(
  started: Date,
  all: LedgerEntry[],
  outcome: { paid: TgbpPaidResponse } | { error: unknown },
): string[] {
  const mine = all.filter((entry) => Date.parse(entry.at) >= started.getTime())
  const payment = mine.find((entry) => entry.action === 'x402' && entry.record === undefined)
  const swap = mine.find((entry) => entry.action === 'swap' && entry.record === undefined)
  const settled = mine.find((entry) => entry.record === 'settled')
  // The swap this run waited on may be one an earlier run started, so its deposit may predate it.
  const converted = mine.find((entry) => entry.record === 'swap-converted')
  const swapId = converted?.swapIntentId ?? swap?.swapIntentId
  const deposited = all.find(
    (entry) => entry.record === 'swap-deposited' && entry.swapIntentId === swapId,
  )
  const lines = [
    '# Live run: a USDC-priced x402 endpoint paid from tGBP on Base',
    '',
    `- Started: ${started.toISOString()}`,
    `- Endpoint: ${shown(url)}`,
    `- Payer: ${account.address}`,
    `- USDC price: ${payment?.usdc ?? 'unknown'} (worth £${payment?.amount ?? 'unknown'})`,
    swap === undefined
      ? `- Swap: none started by this run${converted ? `; it spent swap intent ${converted.swapIntentId}, left open by an earlier run` : ''}`
      : `- Swap: intent ${swap.swapIntentId}, £${swap.amount} of tGBP for ${swap.usdc} USDC at ${swap.rate}`,
    `- Swap deposit transaction: ${txLink(deposited?.transaction)}`,
    `- Swap time, from the tGBP deposit to the conversion: ${
      deposited && converted ? `${secondsBetween(deposited, converted)} s` : 'not measured'
    }`,
    `- Seller settlement transaction: ${txLink(settled?.transaction)}`,
  ]
  if ('paid' in outcome) {
    const { paid } = outcome
    lines.push(`- HTTP status: ${paid.response.status}`)
    if (paid.recordError) lines.push(`- Spend ledger record error: ${paid.recordError}`)
    if (paid.receipt?.outcomeError)
      lines.push(`- Receipt outcome error: ${paid.receipt.outcomeError}`)
  } else {
    const { error } = outcome
    const details = isTgbpKitError(error) ? error.details : {}
    lines.push(
      `- Failed: ${isTgbpKitError(error) ? error.code : 'ERROR'}: ${error instanceof Error ? error.message : String(error)}`,
    )
    if (typeof details.swapIntentId === 'string') {
      lines.push(`- Swap intent: ${details.swapIntentId}`)
    }
    if (details.depositTransaction !== undefined) {
      lines.push(`- Swap deposit transaction: ${txLink(details.depositTransaction)}`)
    }
    if (typeof details.recordError === 'string') {
      lines.push(`- Spend ledger record error: ${details.recordError}`)
    }
  }
  lines.push('')
  return lines
}

async function main(): Promise<void> {
  console.log(`Payer: ${account.address}`)
  console.log(`Spend ledger: ${ledgerPath}`)
  const guard = createSpendGuard({
    policy,
    ledgerPath,
    // The operator starts this run by hand, which approves its one first payment.
    approver: async () => true,
  })
  const pay = createTgbpPaymentFetch({
    publicClient,
    walletClient,
    token,
    maxPencePerRequest: 100,
    guard,
    usdcSwap: { swap: createTgbpSwapClient({ apiKey: required('TGBP_API_KEY') }) },
  })
  const started = new Date()
  let outcome: { paid: TgbpPaidResponse } | { error: unknown }
  try {
    const paid = await pay(url, undefined, { reason: values.reason })
    console.log(`API response ${paid.response.status}:`, await paid.response.text())
    outcome = { paid }
  } catch (error) {
    console.error(error)
    outcome = { error }
  }

  // Every entry, spends and records alike: the run log needs the swap legs as well as the records.
  const lines = runLog(started, await new SpendLedger(ledgerPath).entries(), outcome)
  const log = join(here, 'run-log.md')
  await writeFile(log, lines.join('\n'))
  console.log(lines.join('\n'))
  console.log(`Wrote ${log}`)
  const failed =
    !('paid' in outcome) ||
    outcome.paid.response.status !== 200 ||
    outcome.paid.settlement?.transaction === undefined ||
    outcome.paid.recordError !== undefined ||
    outcome.paid.receipt?.outcomeError !== undefined
  if (failed) process.exitCode = 1
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
