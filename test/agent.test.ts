/**
 * The spend policy, its ledger and the guard: every rule refuses with
 * SPEND_POLICY_DENIED and names itself.
 */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  type Approver,
  createSpendGuard,
  isTgbpKitError,
  loadSpendPolicy,
  parseSpendPolicy,
  type SpendGuardOptions,
  type SpendPolicy,
  type SpendRequest,
  spendPolicyHash,
} from '../src/agent/index.js'

const ALICE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const NOW = new Date('2026-10-21T12:00:00Z')
const MINUTE = 60_000

const POLICY: SpendPolicy = {
  version: 1,
  expiresAt: '2026-12-31T23:59:59Z',
  actions: ['balance', 'transfer', 'mint', 'redeem', 'swap', 'x402'],
  chains: ['sepolia'],
  destinations: [ALICE, 'bank_ok'],
  perTransferCap: '100',
  dailyCap: '150',
  redemptionApprovalAbove: '50',
  x402: {
    services: [
      { match: 'api.example.com', category: 'data' },
      { match: 'https://search.example.com/v1', category: 'search' },
    ],
    categoryBudgets: { data: '60', search: '1' },
    paymentsPerMinute: 3,
  },
}

const transfer = (amount: string, extra: Partial<SpendRequest> = {}): SpendRequest =>
  ({ action: 'transfer', chain: 'sepolia', destination: ALICE, amount, ...extra }) as SpendRequest
const x402 = (
  amount: string,
  reason = 'a weather report',
  url = 'https://api.example.com/weather',
): SpendRequest => ({
  action: 'x402',
  chain: 'sepolia',
  destination: ALICE,
  amount,
  url,
  reason,
})
const yes: Approver = async () => true
const redeem = (amount: string): SpendRequest => ({
  action: 'redeem',
  chain: 'sepolia',
  destination: 'bank_ok',
  amount,
})

let dir: string
let ledgerPath: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tgbp-agent-'))
  ledgerPath = join(dir, 'policy.ledger.jsonl')
})

afterEach(() => rm(dir, { recursive: true, force: true }))

function guard(options: Partial<SpendGuardOptions> = {}) {
  return createSpendGuard({ policy: POLICY, ledgerPath, now: () => NOW, ...options })
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  if (!isTgbpKitError(error, 'SPEND_POLICY_DENIED')) {
    throw new Error(`expected SPEND_POLICY_DENIED, got ${String(error)}`)
  }
  return error.details.rule as string
}

describe('parseSpendPolicy', () => {
  it('accepts a complete policy', () => {
    expect(parseSpendPolicy(POLICY)).toEqual(POLICY)
  })

  it('accepts each signing mode', () => {
    for (const mode of ['local', 'custodial', 'session-key'] as const) {
      expect(parseSpendPolicy({ ...POLICY, mode }).mode).toBe(mode)
    }
  })

  it.each([
    ['an unknown mode', { ...POLICY, mode: 'vault' }, '"mode" must be one of'],
    ['a missing field', { ...POLICY, dailyCap: undefined }, 'missing field "dailyCap"'],
    ['an unknown field', { ...POLICY, dailyCaps: '5' }, 'unknown field "dailyCaps"'],
    ['an unknown action', { ...POLICY, actions: ['bridge'] }, 'unknown action "bridge"'],
    ['a numeric cap', { ...POLICY, perTransferCap: 100 }, '"perTransferCap" must be'],
    ['a negative cap', { ...POLICY, dailyCap: '-1' }, '"dailyCap" must be'],
    ['an expiry with no zone', { ...POLICY, expiresAt: '2026-12-31T23:59' }, '"expiresAt"'],
    ['another version', { ...POLICY, version: 2 }, '"version" must be 1'],
    [
      'x402 with no x402 rules',
      { ...POLICY, x402: undefined },
      'a policy that allows "x402" needs "x402" rules',
    ],
    [
      'an unknown x402 field',
      { ...POLICY, x402: { ...POLICY.x402, perService: 1 } },
      'unknown field "x402.perService"',
    ],
    [
      'a service whose category has no budget',
      { ...POLICY, x402: { ...POLICY.x402, categoryBudgets: { data: '60' } } },
      'spends from "search", which has no budget',
    ],
    [
      'a service that is neither a host nor a URL',
      { ...POLICY, x402: { ...POLICY.x402, services: [{ match: 'api.*', category: 'data' }] } },
      'is not a host name or a URL',
    ],
    [
      'a service URL with a query',
      {
        ...POLICY,
        x402: { ...POLICY.x402, services: [{ match: 'https://a.example/?k=1', category: 'data' }] },
      },
      'no credentials, query or fragment',
    ],
    [
      'a service listed twice',
      {
        ...POLICY,
        x402: {
          ...POLICY.x402,
          services: [
            { match: 'api.example.com', category: 'data' },
            { match: 'api.example.com', category: 'search' },
          ],
        },
      },
      'listed twice',
    ],
    [
      'a category named after an Object property',
      {
        ...POLICY,
        x402: {
          ...POLICY.x402,
          services: [{ match: 'api.example.com', category: 'constructor' }],
          categoryBudgets: {},
        },
      },
      'which has no budget',
    ],
    [
      'one service listed twice in different forms',
      {
        ...POLICY,
        x402: {
          ...POLICY.x402,
          services: [
            { match: 'API.example.com', category: 'data' },
            { match: 'api.example.com', category: 'search' },
          ],
        },
      },
      'listed twice',
    ],
    [
      'zero payments a minute',
      { ...POLICY, x402: { ...POLICY.x402, paymentsPerMinute: 0 } },
      '"x402.paymentsPerMinute" must be',
    ],
    [
      'a swapToUsdc that is not true or false',
      { ...POLICY, x402: { ...POLICY.x402, swapToUsdc: 'yes' } },
      '"x402.swapToUsdc" must be true or false',
    ],
    [
      'swapToUsdc without the swap action',
      { ...POLICY, actions: ['x402'], x402: { ...POLICY.x402, swapToUsdc: true } },
      '"x402.swapToUsdc" needs the "swap" action',
    ],
    [
      'a payee risk threshold other than high or medium',
      { ...POLICY, x402: { ...POLICY.x402, payeeRiskThreshold: 'low' } },
      '"x402.payeeRiskThreshold" must be high or medium',
    ],
    [
      'an allowUnscreenedPayee that is not a boolean',
      { ...POLICY, x402: { ...POLICY.x402, allowUnscreenedPayee: 'yes' } },
      '"x402.allowUnscreenedPayee" must be true or false',
    ],
  ])('rejects %s', (_, input, message) => {
    expect(() => parseSpendPolicy(input)).toThrow(message)
  })

  it('accepts swapToUsdc with the swap action, and leaves it out when absent', () => {
    const swapping = { ...POLICY, x402: { ...POLICY.x402, swapToUsdc: true } } as SpendPolicy
    expect(parseSpendPolicy(swapping)).toEqual(swapping)
    expect(parseSpendPolicy(POLICY).x402).not.toHaveProperty('swapToUsdc')
  })

  it('accepts the payee screening rules, and leaves them out when not given', () => {
    const screened = {
      ...POLICY,
      x402: { ...POLICY.x402, payeeRiskThreshold: 'medium', allowUnscreenedPayee: true },
    }
    expect(parseSpendPolicy(screened)).toEqual(screened)
    expect(parseSpendPolicy(POLICY).x402).not.toHaveProperty('payeeRiskThreshold')
    expect(parseSpendPolicy(POLICY).x402).not.toHaveProperty('allowUnscreenedPayee')
  })

  it('leaves out payee screening rules that spell out their defaults, so the hash holds', () => {
    const defaults = {
      ...POLICY,
      x402: { ...POLICY.x402, payeeRiskThreshold: 'high', allowUnscreenedPayee: false },
    }
    expect(parseSpendPolicy(defaults)).toEqual(parseSpendPolicy(POLICY))
    expect(spendPolicyHash(parseSpendPolicy(defaults))).toBe(
      spendPolicyHash(parseSpendPolicy(POLICY)),
    )
  })

  it('loads a policy file', async () => {
    const path = join(dir, 'policy.json')
    await writeFile(path, JSON.stringify(POLICY))
    await expect(loadSpendPolicy(path)).resolves.toEqual(POLICY)
  })
})

describe('createSpendGuard', () => {
  it('allows an action within the policy and records it in the ledger', async () => {
    await guard().authorize(transfer('40'))
    const [line] = (await readFile(ledgerPath, 'utf8')).trim().split('\n')
    expect(JSON.parse(line ?? '')).toMatchObject({
      day: '2026-10-21',
      action: 'transfer',
      destination: ALICE,
      amount: '40',
    })
  })

  it('refuses a transfer over the per-transfer cap', async () => {
    expect(await refusal(guard().authorize(transfer('100.01')))).toBe('perTransferCap')
  })

  it('refuses a destination that is not allowlisted', async () => {
    const other = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
    expect(await refusal(guard().authorize(transfer('1', { destination: other })))).toBe(
      'destinations',
    )
  })

  it('matches an EVM destination whatever its case', async () => {
    await expect(
      guard().authorize(transfer('1', { destination: ALICE.toLowerCase() })),
    ).resolves.toMatchObject({ destination: ALICE.toLowerCase() })
  })

  it('refuses a chain the policy does not allow', async () => {
    expect(await refusal(guard().authorize(transfer('1', { chain: 'base' })))).toBe('chains')
  })

  it('refuses an action the policy does not allow', async () => {
    const g = guard({ policy: { ...POLICY, actions: ['balance'] } })
    expect(await refusal(g.authorize(transfer('1')))).toBe('actions')
  })

  it('refuses everything once the policy has expired', async () => {
    const g = guard({ now: () => new Date('2027-01-01T00:00:00Z') })
    expect(await refusal(g.authorize({ action: 'balance', chain: 'sepolia' }))).toBe('expiresAt')
    expect(await refusal(g.authorize(transfer('1')))).toBe('expiresAt')
  })

  it('refuses a transfer that would pass the daily cap, and resets on the next UTC day', async () => {
    await guard().authorize(transfer('100'))
    expect(await refusal(guard().authorize(transfer('50.01')))).toBe('dailyCap')
    await guard().authorize(transfer('50'))
    const tomorrow = guard({ now: () => new Date('2026-10-22T00:00:00Z') })
    await expect(tomorrow.authorize(transfer('100'))).resolves.toMatchObject({
      day: '2026-10-22',
      amount: '100',
    })
  })

  it('never lets concurrent actions share out more than the daily cap', async () => {
    const g = guard()
    const results = await Promise.allSettled([1, 2, 3].map(() => g.authorize(transfer('60'))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
  })

  it('refuses when the ledger cannot be read', async () => {
    await mkdir(ledgerPath)
    expect(await refusal(guard().authorize(transfer('1')))).toBe('ledger')
  })

  it('refuses when the ledger holds a corrupt line, rather than counting it as zero', async () => {
    await writeFile(
      ledgerPath,
      `{"at":"${NOW.toISOString()}","day":"2026-10-21","action":"transfer","amount":"lots"}\n`,
    )
    expect(await refusal(guard().authorize(transfer('1')))).toBe('ledger')
  })

  it('refuses, and never breaks the lock, while another process holds it', async () => {
    await writeFile(`${ledgerPath}.lock`, '')
    const old = new Date(Date.now() - 60_000)
    await utimes(`${ledgerPath}.lock`, old, old)
    expect(await refusal(guard({ ledgerLockWaitMs: 50 }).authorize(transfer('1')))).toBe('ledger')
    await expect(readFile(`${ledgerPath}.lock`)).resolves.toBeDefined()
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  it('records an x402 payment with its URL, service, category, price in pence, payee, reason and time', async () => {
    await guard({ approver: yes }).authorize(x402('0.05'))
    const [line] = (await readFile(ledgerPath, 'utf8')).trim().split('\n')
    expect(JSON.parse(line ?? '')).toEqual({
      at: NOW.toISOString(),
      day: '2026-10-21',
      action: 'x402',
      chain: 'sepolia',
      destination: ALICE,
      amount: '0.05',
      url: 'https://api.example.com/weather',
      pence: '5',
      reason: 'a weather report',
      service: 'api.example.com',
      category: 'data',
      firstPayment: true,
    })
  })

  it('counts x402 payments against the same daily cap as transfers', async () => {
    await guard().authorize(transfer('100'))
    await guard({ approver: yes }).authorize(x402('49.99'))
    expect(await refusal(guard().authorize(x402('0.02')))).toBe('dailyCap')
  })

  it('refuses an x402 payment with no reason, or one too long to record', async () => {
    await expect(guard().authorize(x402('0.05', ' '))).rejects.toThrow(RangeError)
    await expect(guard().authorize(x402('0.05', 'x'.repeat(501)))).rejects.toThrow(RangeError)
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  it('leaves balance reads out of the ledger', async () => {
    await guard().authorize({ action: 'balance', chain: 'sepolia' })
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })
})

describe('x402 services', () => {
  const at = (ms: number) => () => new Date(NOW.getTime() + ms)

  it('refuses a payment to a host no service lists, and records nothing', async () => {
    const g = guard({ approver: yes })
    expect(await refusal(g.authorize(x402('0.05', 'a quote', 'https://evil.example/quote')))).toBe(
      'services',
    )
    // A subdomain, and a lookalike path on a listed endpoint's host, are other services.
    for (const url of [
      'https://eu.api.example.com/weather',
      'https://search.example.com/v1x',
      'https://search.example.com/v2/find',
      'http://search.example.com/v1/find',
    ]) {
      expect(await refusal(g.authorize(x402('0.05', 'a quote', url)))).toBe('services')
    }
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  it('matches a host rule only over https on the default port', async () => {
    const g = guard({ approver: yes })
    for (const url of ['http://api.example.com/weather', 'https://api.example.com:8443/weather']) {
      expect(await refusal(g.authorize(x402('0.05', 'a quote', url)))).toBe('services')
    }
    await g.authorize(x402('0.05', 'a quote', 'https://API.example.com:443/weather'))
  })

  it('refuses a policy built in code with rules the parser would reject', () => {
    const x402 = { ...POLICY.x402, paymentsPerMinute: Number.NaN }
    expect(() => guard({ policy: { ...POLICY, x402 } as SpendPolicy })).toThrow(
      '"x402.paymentsPerMinute" must be',
    )
  })

  it('pays a listed endpoint and the paths below it', async () => {
    const g = guard({ approver: yes })
    await g.authorize(x402('0.05', 'a search', 'https://search.example.com/v1'))
    await g.authorize(x402('0.05', 'a search', 'https://search.example.com/v1/find'))
  })

  it('files a URL under the most specific service: an endpoint over its host', async () => {
    const policy: SpendPolicy = {
      ...POLICY,
      x402: {
        services: [
          { match: 'api.example.com', category: 'data' },
          { match: 'https://api.example.com/premium', category: 'search' },
        ],
        categoryBudgets: { data: '60', search: '1' },
        paymentsPerMinute: 3,
      },
    }
    await guard({ policy, approver: yes }).authorize(
      x402('0.05', 'a premium quote', 'https://api.example.com/premium/gbp'),
    )
    const [line] = (await readFile(ledgerPath, 'utf8')).trim().split('\n')
    expect(JSON.parse(line ?? '')).toMatchObject({
      service: 'https://api.example.com/premium',
      category: 'search',
    })
  })

  it('refuses to build a guard from a policy object the parser would reject', () => {
    expect(() => guard({ policy: { ...POLICY, x402: undefined } })).toThrow(
      'a policy that allows "x402" needs "x402" rules',
    )
    expect(() => guard({ policy: { ...POLICY, expiresAt: 'never' } })).toThrow('"expiresAt"')
    expect(() =>
      guard({ policy: { ...POLICY, chains: 'sepolia' } as unknown as SpendPolicy }),
    ).toThrow('"chains"')
  })

  it('gives each category its own rolling 24-hour budget', async () => {
    const g = guard({ approver: yes })
    const search = (amount: string) => x402(amount, 'a search', 'https://search.example.com/v1')
    await g.authorize(search('0.60'))
    await g.authorize(search('0.40'))
    const error = await g.authorize(search('0.01')).catch((e: unknown) => e)
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details).toMatchObject({
      rule: 'categoryBudgets',
      category: 'search',
      spentInCategory: '1',
    })
    // The search budget is spent; the data budget still pays.
    await g.authorize(x402('5'))
    // Moving the search service into another category moves its spend with it.
    const moved: SpendPolicy = {
      ...POLICY,
      x402: {
        services: [{ match: 'https://search.example.com/v1', category: 'lookups' }],
        categoryBudgets: { lookups: '1' },
        paymentsPerMinute: 10,
      },
    }
    expect(await refusal(guard({ policy: moved }).authorize(search('0.01')))).toBe(
      'categoryBudgets',
    )
    // A rolling window: not the next UTC day, but 24 hours after the spend.
    const nextDay = guard({ now: at(13 * 60 * 60_000) })
    expect(await refusal(nextDay.authorize(search('0.01')))).toBe('categoryBudgets')
    await guard({ now: at(24 * 60 * 60_000 + 1) }).authorize(search('0.01'))
  })

  it('asks the owner before the first payment to a service, then lets the budget decide', async () => {
    const asked: unknown[] = []
    let answer = false
    const approver: Approver = async (request) => {
      asked.push(request)
      return answer
    }
    const g = guard({ approver })
    const error = await g.authorize(x402('0.05')).catch((e: unknown) => e)
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details).toMatchObject({
      rule: 'firstPayment',
      service: 'api.example.com',
    })
    expect((error as Error).message).toContain('approval required')
    await expect(readFile(ledgerPath)).rejects.toThrow()

    answer = true
    await g.authorize(x402('0.05'))
    const [approved] = (await readFile(ledgerPath, 'utf8')).trim().split('\n')
    expect(JSON.parse(approved ?? '')).toMatchObject({ firstPayment: true })
    expect(asked).toEqual([
      expect.objectContaining({ action: 'x402', service: 'api.example.com', category: 'data' }),
      expect.objectContaining({
        action: 'x402',
        service: 'api.example.com',
        url: 'https://api.example.com/weather',
      }),
    ])

    // Paid once, so no more questions, even from a guard with no approver at all.
    await guard().authorize(x402('0.05'))
    await guard().authorize(x402('0.05', 'a forecast', 'https://api.example.com/forecast'))
    expect(asked).toHaveLength(2)
    // Another service is new again.
    const search = x402('0.05', 'a search', 'https://search.example.com/v1')
    expect(await refusal(guard({ now: at(MINUTE) }).authorize(search))).toBe('firstPayment')
  })

  it('refuses the first payment when no owner can be asked', async () => {
    expect(await refusal(guard().authorize(x402('0.05')))).toBe('firstPayment')
  })

  it('does not ask the owner about a payment a budget would refuse', async () => {
    let asked = false
    const g = guard({
      approver: async () => {
        asked = true
        return true
      },
    })
    expect(
      await refusal(g.authorize(x402('1.01', 'a search', 'https://search.example.com/v1'))),
    ).toBe('categoryBudgets')
    expect(asked).toBe(false)
  })

  it('allows at most paymentsPerMinute payments in any rolling minute', async () => {
    const g = guard({ approver: yes })
    for (let i = 0; i < 3; i++) await g.authorize(x402('0.01'))
    const error = await g.authorize(x402('0.01')).catch((e: unknown) => e)
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details.rule).toBe(
      'paymentsPerMinute',
    )
    // Every service counts towards the same limit, and other actions do not.
    await guard().authorize(transfer('1'))
    expect(
      await refusal(
        guard({ approver: yes }).authorize(
          x402('0.01', 'a search', 'https://search.example.com/v1'),
        ),
      ),
    ).toBe('paymentsPerMinute')
    expect(await refusal(guard({ now: at(MINUTE - 1) }).authorize(x402('0.01')))).toBe(
      'paymentsPerMinute',
    )
    await guard({ now: at(MINUTE) }).authorize(x402('0.01'))
  })

  it('never lets concurrent payments pass the per-minute limit', async () => {
    await guard({ approver: yes }).authorize(x402('0.01'))
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => guard().authorize(x402('0.01'))),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
  })

  it('refuses when a ledger entry has no readable time, rather than leaving it out of a window', async () => {
    await writeFile(
      ledgerPath,
      '{"at":"soon","day":"2026-10-21","amount":"0.01","action":"x402"}\n',
    )
    expect(await refusal(guard({ approver: yes }).authorize(x402('0.01')))).toBe('ledger')
  })

  it('refuses when a ledger entry has an unknown action, rather than leaving it out of a window', async () => {
    const at = NOW.toISOString()
    await writeFile(
      ledgerPath,
      `{"at":"${at}","day":"2026-10-21","amount":"0.01","action":"x403"}\n`,
    )
    expect(await refusal(guard({ approver: yes }).authorize(x402('0.01')))).toBe('ledger')
  })
})

describe('USDC payments and swap records', () => {
  const HASH = `0x${'ab'.repeat(32)}`
  const usdcPayment = (amount: string): SpendRequest => ({
    ...(x402(amount) as Extract<SpendRequest, { action: 'x402' }>),
    asset: 'USDC',
    usdc: '50',
    rate: '0.8',
  })
  const swapLeg = (amount: string): SpendRequest => ({
    action: 'swap',
    chain: 'sepolia',
    destination: ALICE,
    amount,
    swapIntentId: 'intent_1',
    usdc: '50',
    rate: '0.8',
  })
  const lines = async () =>
    (await readFile(ledgerPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

  it('still reads a ledger written before the swap fields existed', async () => {
    await writeFile(
      ledgerPath,
      `${JSON.stringify({
        at: NOW.toISOString(),
        day: '2026-10-21',
        action: 'x402',
        chain: 'sepolia',
        destination: ALICE,
        amount: '5',
        url: 'https://api.example.com/weather',
        pence: '500',
        reason: 'a weather report',
        service: 'api.example.com',
        category: 'data',
      })}\n`,
    )
    const g = guard()
    await expect(g.budget()).resolves.toMatchObject({ spent: '5' })
    // The old line still marks the service as paid before, so no owner is asked.
    await expect(g.authorize(x402('1'))).resolves.toMatchObject({ amount: '1' })
  })

  /** A record that a swap leg's USDC arrived, or that it ended unconverted. */
  const swapRecord = (record: 'swap-converted' | 'swap-ended', swapIntentId = 'intent_1') =>
    ({
      record,
      action: 'swap',
      chain: 'sepolia',
      destination: ALICE,
      amount: '45',
      swapIntentId,
      usdc: '50',
      status: record === 'swap-converted' ? 'converted' : 'expired',
    }) as const

  it('counts a USDC payment at its pound value, and leaves the swap that buys its USDC out of the daily sum once its USDC arrived', async () => {
    const g = guard({ approver: yes })
    await expect(g.authorize(usdcPayment('40'))).resolves.toMatchObject({
      asset: 'USDC',
      usdc: '50',
      rate: '0.8',
    })
    await g.authorize(swapLeg('45'))
    // Open, the swap counts: its USDC has not been seen to arrive.
    await expect(g.budget()).resolves.toMatchObject({ spent: '85' })
    // Another swap's record, or its own end unconverted, leaves it counted.
    await g.record?.(swapRecord('swap-converted', 'intent_2'))
    await g.record?.(swapRecord('swap-ended'))
    await expect(g.budget()).resolves.toMatchObject({ spent: '85' })
    await g.record?.(swapRecord('swap-converted'))
    await expect(g.budget()).resolves.toMatchObject({ spent: '40' })
    expect((await lines()).slice(0, 2)).toMatchObject([
      { action: 'x402', asset: 'USDC', amount: '40', usdc: '50', rate: '0.8' },
      { action: 'swap', amount: '45', swapIntentId: 'intent_1', usdc: '50', rate: '0.8' },
    ])
    // A swap with no USDC fields is an ordinary swap, and counts.
    await g.authorize({ action: 'swap', chain: 'sepolia', destination: ALICE, amount: '5' })
    await expect(g.budget()).resolves.toMatchObject({ spent: '45' })
  })

  it('counts a USDC payment with no swap behind it, so USDC from anywhere meets the daily cap', async () => {
    const g = guard({ approver: yes })
    await g.authorize(transfer('100'))
    await g.authorize(usdcPayment('40'))
    await expect(g.budget()).resolves.toMatchObject({ spent: '140' })
    expect(await refusal(g.authorize(usdcPayment('11')))).toBe('dailyCap')
  })

  it('still checks a USDC payment against the caps and the category budget', async () => {
    const g = guard({ approver: yes })
    await g.authorize(transfer('100'))
    await g.authorize(transfer('40'))
    expect(await refusal(g.authorize(usdcPayment('20')))).toBe('dailyCap')
    expect(await refusal(guard({ approver: yes }).authorize(usdcPayment('100.01')))).toBe(
      'perTransferCap',
    )
  })

  it('checks a swap that buys USDC against the caps at its tGBP cost, and counts it until its USDC arrives', async () => {
    const g = guard({ approver: yes })
    expect(await refusal(g.authorize(swapLeg('100.01')))).toBe('perTransferCap')
    await g.authorize(transfer('100'))
    await g.authorize(usdcPayment('40'))
    // 140 spent, so a 20 swap would take the day to 160, over the cap of 150.
    expect(await refusal(g.authorize(swapLeg('20')))).toBe('dailyCap')
    await expect(g.authorize(swapLeg('10'))).resolves.toMatchObject({ action: 'swap' })
    await expect(g.budget()).resolves.toMatchObject({ spent: '150' })
    await g.record?.(swapRecord('swap-converted'))
    await expect(g.budget()).resolves.toMatchObject({ spent: '140' })
  })

  it('refuses a swap that buys USDC without its swap intent, and a ledger line that carries one', async () => {
    const leg: SpendRequest = {
      action: 'swap',
      chain: 'sepolia',
      destination: ALICE,
      amount: '1',
      usdc: '50',
      rate: '0.8',
    }
    await expect(guard({ approver: yes }).authorize(leg)).rejects.toThrow('malformed swapIntentId')
    await expect(readFile(ledgerPath)).rejects.toThrow()
    await writeFile(
      ledgerPath,
      `{"at":"${NOW.toISOString()}","day":"2026-10-21","action":"swap","chain":"sepolia","destination":"${ALICE}","amount":"1","usdc":"1"}\n`,
    )
    expect(await refusal(guard().authorize(transfer('1')))).toBe('ledger')
  })

  it('takes a swap-closed record only with its swap intent and a reason', async () => {
    const closed = {
      record: 'swap-closed',
      action: 'swap',
      chain: 'sepolia',
      destination: ALICE,
      amount: '1',
      swapIntentId: 'intent_1',
      usdc: '1',
    } as const
    await expect(guard().record?.({ ...closed, reason: ' ' })).rejects.toThrow('malformed reason')
    await expect(
      guard().record?.({ ...closed, swapIntentId: undefined, reason: 'checked' }),
    ).rejects.toThrow('malformed swapIntentId')
    await expect(
      guard().record?.({ ...closed, reason: 'checked', usdcBefore: '0.0000001' }),
    ).rejects.toThrow('malformed usdcBefore')
    await expect(guard().record?.({ ...closed, reason: 'checked' })).resolves.toMatchObject({
      record: 'swap-closed',
      reason: 'checked',
    })
  })

  it('refuses a USDC asset on any action but x402, and a ledger line that carries one', async () => {
    await expect(
      guard().authorize({ ...transfer('1'), asset: 'USDC' } as SpendRequest),
    ).rejects.toThrow('malformed asset')
    await expect(
      guard().authorize({ ...swapLeg('1'), asset: 'USDC' } as SpendRequest),
    ).rejects.toThrow('malformed asset')
    await expect(readFile(ledgerPath)).rejects.toThrow()
    await writeFile(
      ledgerPath,
      `{"at":"${NOW.toISOString()}","day":"2026-10-21","action":"transfer","chain":"sepolia","destination":"${ALICE}","amount":"100","asset":"USDC"}\n`,
    )
    expect(await refusal(guard().authorize(transfer('1')))).toBe('ledger')
  })

  it('appends records that count towards no cap, budget, rate or first payment', async () => {
    const g = guard()
    for (let i = 0; i < 4; i += 1) {
      await g.record?.({
        record: 'settled',
        action: 'x402',
        chain: 'sepolia',
        destination: ALICE,
        amount: '100',
        url: 'https://api.example.com/weather',
        asset: 'USDC',
        usdc: '125',
        rate: '0.8',
        transaction: HASH,
      })
    }
    await g.record?.({
      record: 'swap-not-ready',
      action: 'swap',
      chain: 'sepolia',
      destination: ALICE,
      amount: '100',
      swapIntentId: 'intent_1',
      transaction: HASH,
      status: 'active',
    })
    await expect(g.budget()).resolves.toMatchObject({ spent: '0' })
    await expect(g.entries?.()).resolves.toHaveLength(5)
    // No settled record stands for the owner's approval of the service's first payment.
    expect(await refusal(g.authorize(x402('1')))).toBe('firstPayment')
    // Nor do records use up the payments a minute.
    const approved = guard({ approver: yes })
    for (let i = 0; i < 3; i += 1) await approved.authorize(x402('1'))
  })

  it('dates a record by the guard clock, whatever time the caller passes', async () => {
    const written = await guard().record?.({
      record: 'swap-ended',
      action: 'swap',
      chain: 'sepolia',
      destination: ALICE,
      amount: '1',
      swapIntentId: 'intent_1',
      status: 'expired',
      at: '2000-01-01T00:00:00.000Z',
      day: '2000-01-01',
    } as never)
    expect(written).toMatchObject({ at: NOW.toISOString(), day: '2026-10-21' })
    expect(await lines()).toMatchObject([{ at: NOW.toISOString(), day: '2026-10-21' }])
  })

  it('refuses a malformed swap field, and a ledger line that carries one', async () => {
    await expect(
      guard({ approver: yes }).authorize({
        ...usdcPayment('1'),
        usdc: '1.0000001',
      } as SpendRequest),
    ).rejects.toThrow('malformed usdc')
    await expect(
      guard().record?.({
        record: 'swap-not-ready',
        action: 'swap',
        chain: 'sepolia',
        destination: ALICE,
        amount: '1',
        swapIntentId: 'no',
      }),
    ).rejects.toThrow('malformed swapIntentId')
    // A field the ledger checks on reading is checked before writing, too.
    await expect(
      guard().record?.({
        record: 'settled',
        action: 'x402',
        chain: 'sepolia',
        destination: ALICE,
        amount: '1',
        service: 5,
      } as never),
    ).rejects.toThrow('the settled record is not a ledger entry')
    await expect(
      guard().record?.({
        record: 'settled',
        action: 'transfer',
        chain: 'sepolia',
        destination: ALICE,
        amount: '1',
        asset: 'USDC',
      }),
    ).rejects.toThrow('malformed asset')
    await expect(readFile(ledgerPath)).rejects.toThrow()

    await writeFile(
      ledgerPath,
      `{"at":"${NOW.toISOString()}","day":"2026-10-21","action":"x402","amount":"1","record":"paid"}\n`,
    )
    expect(await refusal(guard().authorize(transfer('1')))).toBe('ledger')
  })
})

describe('budget', () => {
  it('reports what is left under the daily cap, before and after spending', async () => {
    const g = guard()
    await expect(g.budget()).resolves.toEqual({
      day: '2026-10-21',
      dailyCap: '150',
      spent: '0',
      remaining: '150',
    })
    await g.authorize(transfer('40'))
    await guard({ approver: yes }).authorize(x402('0.05'))
    await expect(g.budget()).resolves.toMatchObject({ spent: '40.05', remaining: '109.95' })
  })

  it('reports nothing left once the policy has expired', async () => {
    const g = guard({ now: () => new Date('2027-01-01T00:00:00Z') })
    await expect(g.budget()).resolves.toMatchObject({ remaining: '0' })
  })

  it('throws SPEND_POLICY_DENIED when the ledger cannot be read', async () => {
    await mkdir(ledgerPath)
    expect(await refusal(guard().budget())).toBe('ledger')
  })
})

describe('redemption approval', () => {
  it('lets a redemption at the threshold through without asking', async () => {
    let asked = false
    const approver: Approver = async () => {
      asked = true
      return true
    }
    await guard({ approver }).authorize(redeem('50'))
    expect(asked).toBe(false)
  })

  it('refuses a redemption over the threshold when no human can be asked', async () => {
    expect(await refusal(guard().authorize(redeem('50.01')))).toBe('redemptionApprovalAbove')
  })

  it('allows it once a human approves', async () => {
    await expect(
      guard({ approver: async () => true }).authorize(redeem('80')),
    ).resolves.toMatchObject({ action: 'redeem', amount: '80' })
  })

  it('refuses it when the human says no', async () => {
    const g = guard({ approver: async () => false })
    expect(await refusal(g.authorize(redeem('80')))).toBe('redemptionApprovalAbove')
  })

  it('refuses on timeout, aborts the request, and ignores a late yes', async () => {
    let aborted = false
    const approver: Approver = (_, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true
        })
        setTimeout(() => resolve(true), 100)
      })
    const g = guard({ approver, approvalTimeoutMs: 20 })
    expect(await refusal(g.authorize(redeem('80')))).toBe('redemptionApprovalAbove')
    expect(aborted).toBe(true)
    // Let the late yes arrive; it must change nothing.
    await new Promise((resolve) => setTimeout(resolve, 120))
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  it('refuses when the approver fails or answers anything but true', async () => {
    const failing = guard({ approver: () => Promise.reject(new Error('client gone')) })
    expect(await refusal(failing.authorize(redeem('80')))).toBe('redemptionApprovalAbove')
    const vague = guard({ approver: async () => 'yes' as unknown as boolean })
    expect(await refusal(vague.authorize(redeem('80')))).toBe('redemptionApprovalAbove')
  })

  it('does not ask a human about a redemption the daily cap would refuse', async () => {
    let asked = false
    await guard().authorize(transfer('100'))
    const g = guard({
      approver: async () => {
        asked = true
        return true
      },
    })
    expect(await refusal(g.authorize(redeem('80')))).toBe('dailyCap')
    expect(asked).toBe(false)
  })
})
