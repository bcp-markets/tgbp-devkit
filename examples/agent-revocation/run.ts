/**
 * Times how long a revoked agent keeps paying: registers an agent with the tGBP API sandbox,
 * revokes it, and logs when the spend guard and the facilitator's credential check first refuse
 * an x402 payment on Base Sepolia. Both must refuse within 15 seconds of the revoke call.
 *
 *   TGBP_API_KEY=<sandbox API key of a KYB-approved client> pnpm agent:revocation
 *
 * It signs nothing and moves no tGBP: both refusals happen before a payment is signed. The
 * agent's wallet is a random address, and its key pair lives only in this process. The log is
 * written to stdout and to `run-<time>.log` beside this file.
 */
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentCredentials } from '../../facilitator/worker/credential.js'
import { createSpendGuard, isTgbpKitError, type SpendRequest } from '../../src/agent/index.js'

const BASE_URL = (process.env.TGBP_BASE_URL ?? 'https://sandbox.tgbp.io').replace(/\/+$/, '')
const API_KEY = process.env.TGBP_API_KEY
const LIMIT_MS = 15_000
const GIVE_UP_MS = 60_000
const POLL_MS = 250
const PAYEE = '0x00000000000000000000000000000000000000b0'

const logPath = join(
  import.meta.dirname,
  `run-${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
)
function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`
  console.log(stamped)
  appendFileSync(logPath, `${stamped}\n`)
}

async function api(path: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY as string },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok)
    throw new Error(`POST ${path} answered ${response.status}: ${text.slice(0, 300)}`)
  return (JSON.parse(text) as { data: Record<string, unknown> }).data
}

async function main(): Promise<void> {
  if (!API_KEY) throw new Error('Set TGBP_API_KEY to the sandbox API key of a KYB-approved client')
  const wallet = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex')}`
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const { kty, crv, x } = await crypto.subtle.exportKey('jwk', pair.publicKey)

  log(`issuer ${BASE_URL}; agent wallet ${wallet} on base-sepolia`)
  const registered = await api('/api/v1/agents', {
    name: 'revocation timing run',
    public_key_jwk: { kty, crv, x },
    wallet_addresses: [{ chain: 'base-sepolia', address: wallet }],
    limits: { per_payment_cap_gbp: '1.00', daily_cap_gbp: '5.00', chains: ['base-sepolia'] },
  })
  const agent = registered.agent as { id: string; credential_id: string }
  const credential = registered.credential as string
  log(`registered agent ${agent.id}, credential ${agent.credential_id}`)

  const dir = await mkdtemp(join(tmpdir(), 'tgbp-revocation-'))
  try {
    const guard = createSpendGuard({
      policy: {
        version: 1,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        actions: ['x402'],
        chains: ['base-sepolia'],
        destinations: [PAYEE],
        perTransferCap: '1',
        dailyCap: '5',
        redemptionApprovalAbove: '0',
        x402: {
          services: [{ match: 'seller.example', category: 'data' }],
          categoryBudgets: { data: '5' },
          paymentsPerMinute: 1_000,
        },
      },
      ledgerPath: join(dir, 'ledger.jsonl'),
      approver: async () => true,
      agentCredential: credential,
    })
    const facilitator = new AgentCredentials(new URL(BASE_URL).origin)
    const payment: SpendRequest = {
      action: 'x402',
      chain: 'base-sepolia',
      destination: PAYEE,
      amount: '0.000001',
      url: 'https://seller.example/report',
      reason: 'revocation timing run',
    }

    await guard.authorize(payment)
    log('spend guard: payment allowed while the credential is active')
    const before = await facilitator.check({ credential }, wallet)
    log(
      `facilitator: ${before.ok ? 'payment allowed' : `refused (${before.reason})`} while the credential is active`,
    )
    if (!before.ok) throw new Error('the facilitator refused an active credential')

    const revokedAt = Date.now()
    log(`revoke call sent for agent ${agent.id}`)
    await api(`/api/v1/agents/${agent.id}/revoke`, { reason: 'revocation timing run' })
    log('revoke call answered')

    let guardRefusedAt: number | undefined
    let facilitatorRefusedAt: number | undefined
    let lastFacilitatorRefusal: string | undefined
    while (
      (guardRefusedAt === undefined || facilitatorRefusedAt === undefined) &&
      Date.now() - revokedAt < GIVE_UP_MS
    ) {
      if (guardRefusedAt === undefined) {
        try {
          await guard.authorize(payment)
        } catch (error) {
          if (!isTgbpKitError(error, 'AGENT_REVOKED')) throw error
          guardRefusedAt = Date.now()
          log(
            `spend guard: refused with AGENT_REVOKED (${error.details.status}) ${guardRefusedAt - revokedAt} ms after the revoke call`,
          )
        }
      }
      if (facilitatorRefusedAt === undefined) {
        const verdict = await facilitator.check({ credential }, wallet)
        if (!verdict.ok && verdict.reason === 'agent_credential_revoked') {
          facilitatorRefusedAt = Date.now()
          log(
            `facilitator: refused with ${verdict.reason} ${facilitatorRefusedAt - revokedAt} ms after the revoke call`,
          )
        } else if (!verdict.ok && verdict.reason !== lastFacilitatorRefusal) {
          // Any other refusal, such as an issuer the facilitator cannot read, would stall the run.
          lastFacilitatorRefusal = verdict.reason
          log(`facilitator: refused with ${verdict.reason} (${verdict.detail}); still waiting`)
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }

    const times = [guardRefusedAt, facilitatorRefusedAt].map((at) =>
      at === undefined ? Infinity : at - revokedAt,
    )
    const pass = times.every((ms) => ms <= LIMIT_MS)
    log(
      `${pass ? 'PASS' : 'FAIL'}: spend guard ${times[0]} ms, facilitator ${times[1]} ms; limit ${LIMIT_MS} ms`,
    )
    if (!pass) process.exitCode = 1
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  log(`ERROR ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
