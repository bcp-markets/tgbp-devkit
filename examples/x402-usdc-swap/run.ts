/**
 * An agent pays a USDC-priced x402 endpoint on Base mainnet from a tGBP balance: the client swaps
 * tGBP to USDC through the swap service, then pays the seller in USDC. Every cap in the run's spend
 * policy is £1, so the run cannot spend more than that. It writes a run log beside this file with
 * the swap's deposit transaction, the seller's settlement transaction and how long the swap took.
 *
 *   pnpm x402:usdc-swap --url <USDC-priced x402 endpoint> --pay-to <the seller's payTo address>
 *
 * Environment:
 *   BASE_RPC_URL       a Base mainnet RPC endpoint
 *   PAYER_PRIVATE_KEY  the payer's key. The payer holds tGBP and a little ETH on Base, and its
 *                      address is in the swap account's approved address book
 *   TGBP_API_KEY       the swap service API key
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createPublicClient, createWalletClient, getAddress, http, isAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'

import { createSpendGuard } from '../../src/agent/guard.js'
import type { LedgerEntry } from '../../src/agent/ledger.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { createTgbpSwapClient } from '../../src/api/swap.js'
import { getEvmToken } from '../../src/registry/index.js'
import { createTgbpPaymentFetch } from '../../src/x402/client.js'

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    'pay-to': { type: 'string' },
    reason: { type: 'string', default: 'a USDC-priced API call' },
  },
})

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`set ${name}`)
  return value
}

if (values.url === undefined) throw new Error('pass --url <USDC-priced x402 endpoint>')
const url: string = values.url
const payToArg = values['pay-to']
if (payToArg === undefined || !isAddress(payToArg)) {
  throw new Error("pass --pay-to <the seller's payTo address>")
}
const payTo = getAddress(payToArg)
const rpcUrl = required('BASE_RPC_URL')
const token = getEvmToken('base')
const account = privateKeyToAccount(required('PAYER_PRIVATE_KEY') as `0x${string}`)

// No `chain`: Base's OP-stack formatters give a client type the kit's `PublicClient` does not accept, and reads need none.
const publicClient = createPublicClient({ transport: http(rpcUrl) })
const walletClient = createWalletClient({ chain: base, transport: http(rpcUrl), account })

/** One payment to the seller and one swap, at most £1 each and £1 in all, today. */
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
    services: [{ match: url, category: 'live-run' }],
    categoryBudgets: { 'live-run': '1' },
    paymentsPerMinute: 1,
    swapToUsdc: true,
  },
}

/** Seconds between two ledger timestamps. */
function secondsBetween(from: LedgerEntry, to: LedgerEntry): number {
  return Math.round((Date.parse(to.at) - Date.parse(from.at)) / 1000)
}

async function main(): Promise<void> {
  console.log(`Payer: ${account.address}`)
  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-x402-usdc-swap-'))
  const ledgerPath = join(ledgerDir, 'ledger.jsonl')
  try {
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
    const paid = await pay(url, undefined, { reason: values.reason })
    console.log(`API response ${paid.response.status}:`, await paid.response.text())

    const entries = await guard.records?.()
    if (entries === undefined) throw new Error('the guard kept no records')
    const swap = entries.find((entry) => entry.action === 'swap' && entry.record === undefined)
    const converted = entries.find((entry) => entry.record === 'swap-converted')
    const payment = entries.find((entry) => entry.action === 'x402' && entry.record === undefined)
    const settled = entries.find((entry) => entry.record === 'settled')
    const lines = [
      '# Live run: a USDC-priced x402 endpoint paid from tGBP on Base',
      '',
      `- Started: ${started.toISOString()}`,
      `- Endpoint: ${url}`,
      `- Payer: ${account.address}`,
      `- USDC paid: ${payment?.usdc ?? 'unknown'} (worth £${payment?.amount ?? 'unknown'})`,
      swap === undefined
        ? '- Swap: none, the payer already held enough USDC'
        : `- Swap: intent ${swap.swapIntentId}, £${swap.amount} of tGBP for ${swap.usdc} USDC at ${swap.rate}`,
      `- Swap deposit transaction: ${converted?.transaction ? `${token.explorerUrl}/tx/${converted.transaction}` : 'none'}`,
      `- Swap time, from authorizing the swap to its conversion: ${
        swap && converted ? `${secondsBetween(swap, converted)} s` : 'not measured'
      }`,
      `- Seller settlement transaction: ${settled?.transaction ? `${token.explorerUrl}/tx/${settled.transaction}` : 'none'}`,
      `- HTTP status: ${paid.response.status}`,
      '',
    ]
    const log = join(dirname(fileURLToPath(import.meta.url)), 'run-log.md')
    await writeFile(log, lines.join('\n'))
    console.log(lines.join('\n'))
    console.log(`Wrote ${log}`)
    if (paid.response.status !== 200 || settled?.transaction === undefined) process.exitCode = 1
  } finally {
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
