/**
 * Runs the session-key pilot on Base Sepolia and writes its run log. See README.md.
 *
 *   OWNER_PRIVATE_KEY=… AGENT_PRIVATE_KEY=… FACILITATOR_PRIVATE_KEY=… \
 *     pnpm exec tsx examples/session-keys/run.ts --payee 0x… --log examples/session-keys/base-sepolia-run.log
 */
import { appendFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  isAddress,
  type PublicClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'

import { TGBP_BASE_SEPOLIA } from '../../src/x402/token.js'
import { runPilot } from './pilot.js'

const { values } = parseArgs({
  options: { payee: { type: 'string' }, log: { type: 'string' }, rpc: { type: 'string' } },
})
if (!values.payee || !isAddress(values.payee)) throw new Error('pass --payee <address>')
const rpc = values.rpc ?? process.env.TGBP_RPC_URL_BASE_SEPOLIA ?? 'https://sepolia.base.org'
const transport = http(rpc)
const key = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`set ${name}`)
  return privateKeyToAccount(value as Hex)
}
const wallet = (name: string) =>
  createWalletClient({ account: key(name), chain: baseSepolia, transport })
const log = (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`
  console.log(stamped)
  if (values.log) appendFileSync(values.log, `${stamped}\n`)
}
// No chain formatters: the pilot reads blocks the same way on any EVM chain.
const publicClient: PublicClient = createPublicClient({ transport })

await runPilot({
  publicClient,
  owner: wallet('OWNER_PRIVATE_KEY'),
  agent: wallet('AGENT_PRIVATE_KEY'),
  gas: wallet('FACILITATOR_PRIVATE_KEY'),
  token: TGBP_BASE_SEPOLIA,
  payee: values.payee,
  async waitUntil(timestamp) {
    while (Number((await publicClient.getBlock()).timestamp) <= timestamp) {
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  },
  log,
}).catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
