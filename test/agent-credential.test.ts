/**
 * The agent credential (src/agent/credential.ts) and the spend guard's status check: a revoked,
 * expired or unknown credential refuses with AGENT_REVOKED before anything is signed, and a status
 * that cannot be read refuses unless the policy allows it.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  CredentialStatusChecker,
  decodeAgentCredential,
  IssuerKeys,
  MAX_STATUS_CACHE_MS,
  MalformedCredential,
  namedWallet,
  RevocationList,
  verifyAgentCredential,
} from '../src/agent/credential.js'
import {
  createSpendGuard,
  isTgbpKitError,
  type SpendGuardOptions,
  type SpendPolicy,
  type SpendRequest,
} from '../src/agent/index.js'
import {
  AGENT_WALLET,
  CREDENTIAL_ID,
  type FakeIssuer,
  fakeIssuer,
  ISSUER,
} from './credential-fakes.js'

const PAYEE = '0x00000000000000000000000000000000000000b0'
const START = Date.parse('2026-10-21T12:00:00Z')

const POLICY: SpendPolicy = {
  version: 1,
  expiresAt: '2026-12-31T23:59:59Z',
  actions: ['balance', 'transfer', 'x402'],
  chains: ['base-sepolia'],
  destinations: [PAYEE],
  perTransferCap: '100',
  dailyCap: '150',
  redemptionApprovalAbove: '50',
  x402: {
    services: [{ match: 'api.example.com', category: 'data' }],
    categoryBudgets: { data: '60' },
    paymentsPerMinute: 100,
  },
}

const x402 = (amount = '0.01'): SpendRequest => ({
  action: 'x402',
  chain: 'base-sepolia',
  destination: PAYEE,
  amount,
  url: 'https://api.example.com/weather',
  reason: 'a weather report',
})

let clock: number
let dir: string
let ledgerPath: string
let issuer: FakeIssuer

beforeEach(async () => {
  clock = START
  dir = await mkdtemp(join(tmpdir(), 'tgbp-credential-'))
  ledgerPath = join(dir, 'policy.ledger.jsonl')
  issuer = await fakeIssuer(() => clock)
})

afterEach(() => rm(dir, { recursive: true, force: true }))

async function guard(options: Partial<SpendGuardOptions> = {}, policy = POLICY) {
  return createSpendGuard({
    policy,
    ledgerPath,
    now: () => new Date(clock),
    agentCredential: await issuer.sign(),
    fetch: issuer.fetch,
    // The first payment to a service waits for its owner.
    approver: async () => true,
    ...options,
  })
}

async function ledger(): Promise<Record<string, unknown>[]> {
  const text = await readFile(ledgerPath, 'utf8')
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a refusal')
    },
    (error: unknown) => error,
  )
}

describe('decodeAgentCredential', () => {
  it('reads the id, issuer, expiry, status URL and wallets of a tGBP agent credential', async () => {
    const credential = decodeAgentCredential(await issuer.sign())
    expect(credential).toMatchObject({
      id: CREDENTIAL_ID,
      issuer: ISSUER,
      kid: 'test-issuer-key',
      statusUrl: `${ISSUER}/api/v1/public/agent-credentials/${CREDENTIAL_ID}/status`,
      wallets: [{ chain: 'base-sepolia', address: AGENT_WALLET.toLowerCase() }],
    })
    expect(credential.expiresAt).toBeGreaterThan(START)
  })

  it.each([
    ['not a JWT', async () => 'abc'],
    ['another alg', async () => issuer.sign({}, { alg: 'ES256' })],
    ['another typ', async () => issuer.sign({}, { typ: 'JWT' })],
    ['no kid', async () => issuer.sign({}, { kid: undefined })],
    ['another type', async () => issuer.sign({ type: ['VerifiableCredential'] })],
    ['an http issuer', async () => issuer.sign({ iss: 'http://sandbox.tgbp.io' })],
    ['no exp', async () => issuer.sign({ exp: undefined })],
    ['no wallets', async () => issuer.sign({ credentialSubject: { wallets: [] } })],
    [
      'a status URL on another host',
      async () =>
        issuer.sign({ credentialStatus: { id: 'https://evil.example/status', type: 'x' } }),
    ],
  ])('refuses a credential with %s', async (_, make) => {
    await expect(make().then(decodeAgentCredential)).rejects.toBeInstanceOf(MalformedCredential)
  })

  it('matches a payer to a wallet the credential names, whatever its case', async () => {
    const credential = decodeAgentCredential(await issuer.sign())
    expect(namedWallet(credential, AGENT_WALLET)).toBeDefined()
    expect(namedWallet(credential, PAYEE)).toBeUndefined()
  })
})

describe('verifyAgentCredential', () => {
  it("verifies the issuer's signature and refuses a tampered payload or an unknown key", async () => {
    const jwt = await issuer.sign()
    expect(await verifyAgentCredential(decodeAgentCredential(jwt), issuer.jwks.keys)).toBe(true)

    const [header, , signature] = jwt.split('.')
    const forged = (await issuer.sign({ exp: Math.floor(START / 1000) + 999_999_999 })).split(
      '.',
    )[1]
    const tampered = decodeAgentCredential(`${header}.${forged}.${signature}`)
    expect(await verifyAgentCredential(tampered, issuer.jwks.keys)).toBe(false)

    const other = await fakeIssuer(() => clock)
    expect(await verifyAgentCredential(decodeAgentCredential(jwt), other.jwks.keys)).toBe(false)
    expect(await verifyAgentCredential(decodeAgentCredential(jwt), [])).toBe(false)
  })
})

describe('CredentialStatusChecker', () => {
  it('reuses an answer for at most ten seconds, and keeps a revocation', async () => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: issuer.fetch,
      now: () => clock,
    })
    expect(await checker.check()).toEqual({ state: 'active' })
    issuer.state.revoked.add(CREDENTIAL_ID)
    clock += MAX_STATUS_CACHE_MS - 1
    expect(await checker.check()).toEqual({ state: 'active' })
    clock += 1
    expect(await checker.check()).toMatchObject({ state: 'revoked' })
    issuer.state.revoked.delete(CREDENTIAL_ID)
    clock += 60_000
    expect(await checker.check()).toMatchObject({ state: 'revoked' })
  })

  it('refuses a cache longer than ten seconds', async () => {
    const credential = decodeAgentCredential(await issuer.sign())
    expect(() => new CredentialStatusChecker(credential, { cacheMs: 10_001 })).toThrow(RangeError)
  })

  it('calls a credential past its exp expired without asking', async () => {
    const checker = new CredentialStatusChecker(
      decodeAgentCredential(await issuer.sign({ exp: Math.floor(START / 1000) })),
      { fetch: issuer.fetch, now: () => clock },
    )
    expect(await checker.check()).toEqual({ state: 'expired' })
    expect(issuer.fetch.calls).toEqual([])
  })

  it('shares one request between concurrent checks', async () => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: issuer.fetch,
      now: () => clock,
    })
    await Promise.all([checker.check(), checker.check(), checker.check()])
    expect(issuer.fetch.calls).toHaveLength(1)
  })

  it("ends only the aborted caller's wait, and gives the others the shared answer", async () => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: issuer.fetch,
      now: () => clock,
    })
    const controller = new AbortController()
    const first = checker.check(controller.signal)
    const second = checker.check()
    controller.abort(new Error('the caller gave up'))
    await expect(first).rejects.toThrow('the caller gave up')
    expect(await second).toEqual({ state: 'active' })
    expect(issuer.fetch.calls).toHaveLength(1)
  })

  it('asks again when the clock goes back, rather than keep an answer', async () => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: issuer.fetch,
      now: () => clock,
    })
    await checker.check()
    clock -= 60_000
    await checker.check()
    expect(issuer.fetch.calls).toHaveLength(2)
  })

  it('reads the status without following a redirect', async () => {
    const seen: RequestInit[] = []
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: ((input: string, init: RequestInit) => {
        seen.push(init)
        return issuer.fetch(input, init)
      }) as typeof fetch,
      now: () => clock,
    })
    await checker.check()
    expect(seen[0]?.redirect).toBe('manual')
  })

  it.each([
    [429, undefined],
    [503, undefined],
    [302, true],
    [403, true],
    [410, true],
  ])(
    'reads a %i as unreachable, and as unreadable unless it is an outage',
    async (code, unreadable) => {
      const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
        fetch: issuer.fetch,
        now: () => clock,
      })
      issuer.state.outage = code
      const status = await checker.check()
      expect(status).toMatchObject({ state: 'unreachable' })
      expect((status as { unreadable?: boolean }).unreadable).toBe(unreadable)
    },
  )

  it.each([
    ['a 404 as unknown', 404, { state: 'unknown' }],
    ['a 500 as unreachable', 500, { state: 'unreachable' }],
    ['no answer as unreachable', 'down' as const, { state: 'unreachable' }],
  ])('reads %s, and asks again next time', async (_, outage, expected) => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: issuer.fetch,
      now: () => clock,
    })
    issuer.state.outage = outage
    expect(await checker.check()).toMatchObject(expected)
    issuer.state.outage = undefined
    if (expected.state === 'unreachable') expect(await checker.check()).toEqual({ state: 'active' })
  })

  it('calls an answer for another credential unreadable', async () => {
    const checker = new CredentialStatusChecker(decodeAgentCredential(await issuer.sign()), {
      fetch: (async () =>
        Response.json({
          success: true,
          data: {
            credential_id: '00000000-0000-0000-0000-000000000000',
            status: 'active',
            valid: true,
          },
        })) as typeof fetch,
      now: () => clock,
    })
    expect(await checker.check()).toMatchObject({ state: 'unreachable', unreadable: true })
  })
})

describe('RevocationList and IssuerKeys', () => {
  it('reuses the revocation list for at most ten seconds', async () => {
    const list = new RevocationList(ISSUER, { fetch: issuer.fetch, now: () => clock })
    expect(await list.has(CREDENTIAL_ID)).toBe(false)
    issuer.state.revoked.add(CREDENTIAL_ID)
    clock += MAX_STATUS_CACHE_MS - 1
    expect(await list.has(CREDENTIAL_ID)).toBe(false)
    clock += 1
    expect(await list.has(CREDENTIAL_ID)).toBe(true)
    expect(await list.has(CREDENTIAL_ID.toUpperCase())).toBe(true)
  })

  it('throws when the revocation list cannot be read, and reads it again next time', async () => {
    const list = new RevocationList(ISSUER, { fetch: issuer.fetch, now: () => clock })
    issuer.state.outage = 503
    await expect(list.has(CREDENTIAL_ID)).rejects.toThrow(/revocation list answered 503/)
    issuer.state.outage = undefined
    expect(await list.has(CREDENTIAL_ID)).toBe(false)
  })

  it('keeps known keys, and reads again for an unknown kid at most every ten seconds', async () => {
    const keys = new IssuerKeys(ISSUER, { fetch: issuer.fetch, now: () => clock })
    await keys.forKid('test-issuer-key')
    await keys.forKid('test-issuer-key')
    expect(issuer.fetch.calls).toHaveLength(1)
    await keys.forKid('rotated')
    expect(issuer.fetch.calls).toHaveLength(1)
    clock += MAX_STATUS_CACHE_MS
    await keys.forKid('rotated')
    expect(issuer.fetch.calls).toHaveLength(2)
  })

  it('refuses a key refresh window over ten seconds or a negative key age', () => {
    expect(() => new IssuerKeys(ISSUER, { cacheMs: 10_001 })).toThrow(RangeError)
    expect(() => new IssuerKeys(ISSUER, { maxAgeMs: -1 })).toThrow(RangeError)
  })
})

describe('the spend guard with an agent credential', () => {
  it('refuses the next payment once the agent is revoked mid-run, before anything is signed, and records it', async () => {
    const spend = await guard()
    expect(await spend.authorize(x402())).toMatchObject({
      credential: { id: CREDENTIAL_ID, status: 'active' },
    })

    issuer.state.revoked.add(CREDENTIAL_ID)
    clock += MAX_STATUS_CACHE_MS
    const error = await failure(spend.authorize(x402()))
    expect(isTgbpKitError(error, 'AGENT_REVOKED')).toBe(true)
    expect((error as { details: unknown }).details).toMatchObject({
      rule: 'agentCredential',
      credentialId: CREDENTIAL_ID,
      status: 'revoked',
      revokedAt: '2026-10-21T12:00:00.000Z',
    })

    const entries = await ledger()
    expect(entries).toHaveLength(2)
    expect(entries[1]).toMatchObject({
      action: 'x402',
      record: 'agent-revoked',
      url: 'https://api.example.com/weather',
      credential: { id: CREDENTIAL_ID, status: 'revoked' },
    })
    // The refusal record counts towards no cap.
    expect((await spend.budget()).spent).toBe('0.01')
  })

  it.each([
    ['expired', (i: FakeIssuer) => i.state.expired.add(CREDENTIAL_ID), 'expired'],
    ['unknown to the API', (i: FakeIssuer) => (i.state.outage = 404), 'unknown'],
  ])('refuses a credential the API calls %s', async (_, set, status) => {
    const spend = await guard()
    set(issuer)
    const error = await failure(spend.authorize(x402()))
    expect(isTgbpKitError(error, 'AGENT_REVOKED')).toBe(true)
    expect((error as { details: { status: string } }).details.status).toBe(status)
  })

  it('refuses a credential past its exp without asking the API', async () => {
    const spend = await guard({
      agentCredential: await issuer.sign({ exp: Math.floor(START / 1000) }),
    })
    const error = await failure(spend.authorize(x402()))
    expect(isTgbpKitError(error, 'AGENT_REVOKED')).toBe(true)
    expect(issuer.fetch.calls).toEqual([])
  })

  it('checks every action that moves value, and not a balance read', async () => {
    const spend = await guard()
    issuer.state.revoked.add(CREDENTIAL_ID)
    await spend.authorize({ action: 'balance', chain: 'base-sepolia' })
    const transfer = { action: 'transfer', chain: 'base-sepolia', destination: PAYEE, amount: '1' }
    expect(
      isTgbpKitError(await failure(spend.authorize(transfer as SpendRequest)), 'AGENT_REVOKED'),
    ).toBe(true)
  })

  it('refuses by default when the status cannot be checked, and records nothing spent', async () => {
    const spend = await guard()
    issuer.state.outage = 'down'
    const error = await failure(spend.authorize(x402()))
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED')).toBe(true)
    expect((error as { details: unknown }).details).toMatchObject({
      rule: 'agentCredential',
      credentialId: CREDENTIAL_ID,
    })
    expect((await spend.budget()).spent).toBe('0')
  })

  it('lets a payment through when the policy allows an unreachable status, and records it', async () => {
    const spend = await guard({}, { ...POLICY, allowUnreachableCredentialStatus: true })
    issuer.state.outage = 503
    expect(await spend.authorize(x402())).toMatchObject({
      credential: {
        id: CREDENTIAL_ID,
        status: 'unreachable',
        error: 'the status endpoint answered 503',
      },
    })
    expect((await ledger())[0]).toMatchObject({ credential: { status: 'unreachable' } })
  })

  it('refuses an answer it cannot read even when the policy allows an unreachable status', async () => {
    const spend = await guard(
      {
        fetch: (async () =>
          Response.json({ success: true, data: { status: 'active' } })) as typeof fetch,
      },
      { ...POLICY, allowUnreachableCredentialStatus: true },
    )
    const error = await failure(spend.authorize(x402()))
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED')).toBe(true)
  })

  it('refuses to build a guard with a malformed credential or a cache over ten seconds', async () => {
    await expect(guard({ agentCredential: 'not.a.credential' })).rejects.toThrow(RangeError)
    await expect(guard({ credentialStatusCacheMs: 60_000 })).rejects.toThrow(RangeError)
  })

  it('checks again after a human approves, so a revocation during the wait refuses', async () => {
    const spend = await guard({
      approver: async () => {
        issuer.state.revoked.add(CREDENTIAL_ID)
        clock += MAX_STATUS_CACHE_MS
        return true
      },
    })
    expect(isTgbpKitError(await failure(spend.authorize(x402())), 'AGENT_REVOKED')).toBe(true)
  })

  it('reads a ledger line with a malformed credential as corrupt', async () => {
    const spend = await guard()
    await spend.authorize(x402())
    const { appendFile } = await import('node:fs/promises')
    await appendFile(
      ledgerPath,
      `${JSON.stringify({ ...(await ledger())[0], credential: { id: '', status: 'fine' } })}\n`,
    )
    await expect(spend.budget()).rejects.toThrow(/cannot be read/)
  })
})
