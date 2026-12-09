/**
 * AP2 v0.2 mandates: verifying them, and the spend guard paying under them.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type DecisionInputs, inputsOf, rerunDecision } from '../src/agent/decision.js'
import {
  createSpendGuard,
  parseSpendPolicy,
  type SpendGuard,
  type SpendPolicy,
  type SpendRequest,
} from '../src/agent/index.js'
import { verifyMandate } from '../src/agent/mandates.js'
import { publicKeyOf } from '../src/agent/sdjwt.js'
import { isTgbpKitError } from '../src/errors.js'
import {
  breakSignature,
  closedCheckout,
  closedPayment,
  delegate,
  disclosed,
  issue,
  mandateHash,
  openCheckout,
  openPayment,
  rootMandate,
  testKey,
} from './ap2-fakes.js'

const PAY_TO = '0x1111111111111111111111111111111111111111'
const OTHER = '0x3333333333333333333333333333333333333333'
const URL_PAID = 'https://api.example.com/quote'

const user = testKey('user-key-1')
const agent = testKey()
const keys = [publicKeyOf(user.jwk)]

/** The base64url SHA-256 of an SD-JWT's signed header and payload: an open mandate's id. */
function signedHash(sdJwt: string): string {
  const jwt = sdJwt.split('~')[0] as string
  return createHash('sha256')
    .update(jwt.slice(0, jwt.lastIndexOf('.')))
    .digest('base64url')
}

/** `sdJwt` without the disclosures `drop` picks, by their disclosed value. */
function withhold(sdJwt: string, drop: (value: unknown) => boolean): string {
  const [jwt, ...disclosures] = sdJwt.split('~').slice(0, -1)
  const kept = disclosures.filter(
    (d) => !drop(JSON.parse(Buffer.from(d, 'base64url').toString()).at(-1)),
  )
  return `${[jwt, ...kept].join('~')}~`
}

/** The open Checkout Mandate, and an open Payment Mandate that references it. */
function openPair(
  constraints: Record<string, unknown>[] = [],
  claims: Record<string, unknown> = {},
  payee = PAY_TO,
): [string, string] {
  const checkout = rootMandate(openCheckout(PAY_TO, agent), user)
  const payment = rootMandate(
    openPayment(payee, agent, constraints, claims, mandateHash(checkout)),
    user,
  )
  return [payment, checkout]
}

/** An open Payment Mandate and the closed one the agent signed under it, for `pence`. */
function closedChain(pence = 5, claims: Record<string, unknown> = {}): string {
  const open = rootMandate(openPayment(PAY_TO, agent, [], {}, 'unchecked-in-a-chain'), user)
  return delegate(open, closedPayment(PAY_TO, pence, claims), agent)
}

/** An `exp` an hour from now, in seconds. */
const hourFromNow = () => Math.floor(Date.now() / 1000) + 3600

/** An open mandate's claims without the constraints that name its payees or merchants. */
function unnamed(claims: Record<string, unknown>): Record<string, unknown> {
  const constraints = claims.constraints as Record<string, unknown>[]
  return {
    ...claims,
    constraints: constraints.filter(
      (c) => c.type !== 'payment.allowed_payees' && c.type !== 'checkout.allowed_merchants',
    ),
  }
}

/** An open Payment Mandate and the open Checkout Mandate it references, neither naming a payee. */
function unnamedPair(claims: Record<string, unknown> = {}): [string, string] {
  const checkout = rootMandate(unnamed(openCheckout(PAY_TO, agent)), user)
  const payment = rootMandate(
    unnamed(openPayment(PAY_TO, agent, [], claims, mandateHash(checkout))),
    user,
  )
  return [payment, checkout]
}

/**
 * A closed Payment Mandate and the closed Checkout Mandate it pays, each
 * delegated from its open mandate, for `pence`. With `named` false, only the
 * agent's closed mandates name the payee: the person's open ones do not.
 */
function closedPair(pence = 5, named = true): [string, string] {
  const person = (claims: Record<string, unknown>) =>
    rootMandate(named ? claims : unnamed(claims), user)
  const openCheckoutMandate = person(openCheckout(PAY_TO, agent))
  const checkout = closedCheckout(PAY_TO, pence)
  const open = person(openPayment(PAY_TO, agent, [], {}, mandateHash(openCheckoutMandate)))
  const payment = closedPayment(PAY_TO, pence, { transaction_id: checkout.checkout_hash })
  return [delegate(open, payment, agent), delegate(openCheckoutMandate, checkout, agent)]
}

describe('verifyMandate', () => {
  const now = new Date()
  const examples: [string, () => string, string, string][] = [
    [
      'an open Payment Mandate',
      () => rootMandate(openPayment(PAY_TO, agent), user),
      'payment',
      'open',
    ],
    ['a closed Payment Mandate', () => closedChain(), 'payment', 'closed'],
    [
      'an open Checkout Mandate',
      () => rootMandate(openCheckout(PAY_TO, agent), user),
      'checkout',
      'open',
    ],
    [
      'a closed Checkout Mandate',
      () =>
        delegate(rootMandate(openCheckout(PAY_TO, agent), user), closedCheckout(PAY_TO, 5), agent),
      'checkout',
      'closed',
    ],
  ]

  for (const [name, make, type, stage] of examples) {
    it(`verifies ${name} from the spec's example`, () => {
      const mandate = make()
      const { hops } = verifyMandate(mandate, keys, now)
      const last = hops.at(-1)
      expect(last?.ref).toMatchObject({ type, stage })
      // The hash is the spec's sd_hash of the last SD-JWT as presented.
      const lastSdJwt = mandate.split('~~').at(-1) as string
      expect(last?.ref.hash).toBe(mandateHash(lastSdJwt))
      // An open mandate's id is the hash of its signed part, which its holder cannot change.
      if (stage === 'open') expect(last?.ref.id).toBe(signedHash(lastSdJwt))
    })

    it(`refuses ${name} with a broken signature`, () => {
      expect(() => verifyMandate(breakSignature(make()), keys, now)).toThrow(/signature/)
    })
  }

  it('names a closed mandate by its transaction_id or checkout_hash', () => {
    const payment = verifyMandate(closedChain(), keys, now).hops.at(-1)?.ref
    expect(payment?.id).toBe('NivWhuqfzcvZNapvIEJ2-3tsdQLkiuIcye2g46WVgX8')
    const closed = closedCheckout(PAY_TO, 5)
    const open = rootMandate(openCheckout(PAY_TO, agent), user)
    const checkout = verifyMandate(delegate(open, closed, agent), keys, now).hops.at(-1)?.ref
    expect(checkout?.id).toBe(closed.checkout_hash)
  })

  it('accepts a closed mandate the person signed directly', () => {
    const { hops } = verifyMandate(rootMandate(closedPayment(PAY_TO, 5), user), keys, now)
    expect(hops.map((hop) => hop.ref.stage)).toEqual(['closed'])
  })

  it('refuses a mandate signed by a key the policy does not trust', () => {
    const stranger = testKey()
    expect(() =>
      verifyMandate(rootMandate(openPayment(PAY_TO, agent), stranger), keys, now),
    ).toThrow(/trusted key/)
  })

  it('refuses a closed hop signed by a key other than the one the open mandate names', () => {
    const open = rootMandate(openPayment(PAY_TO, agent), user)
    expect(() =>
      verifyMandate(delegate(open, closedPayment(PAY_TO, 5), testKey()), keys, now),
    ).toThrow(/signature/)
  })

  it('refuses a closed hop bound to a different open mandate', () => {
    const open = rootMandate(openPayment(PAY_TO, agent), user)
    const chain = delegate(open, closedPayment(PAY_TO, 5), agent, { sd_hash: 'not-the-hash' })
    expect(() => verifyMandate(chain, keys, now)).toThrow(/not bound/)
  })

  it('refuses a mandate type, a constraint or a schema AP2 v0.2 does not define', () => {
    const refuse = (mandate: Record<string, unknown>, message: RegExp) =>
      expect(() => verifyMandate(rootMandate(mandate, user), keys, now)).toThrow(message)
    refuse({ ...openPayment(PAY_TO, agent), vct: 'mandate.payment.open.2' }, /not an AP2 v0.2/)
    refuse(openPayment(PAY_TO, agent, [{ type: 'payment.surprise' }]), /not an AP2 v0.2 constraint/)
    refuse({ ...closedPayment(PAY_TO, 5), payee: undefined }, /needs "payee"/)
    refuse(
      { ...closedPayment(PAY_TO, 5), payment_amount: { amount: 5.5, currency: 'GBP' } },
      /malformed/,
    )
    const { constraints, ...noConstraints } = openPayment(PAY_TO, agent)
    expect(constraints).toBeDefined()
    refuse(noConstraints, /needs "constraints"/)
  })

  it('refuses an expired mandate, and one issued in the future', () => {
    const later = new Date(now.getTime() + 2 * 3600_000)
    expect(() => verifyMandate(rootMandate(openPayment(PAY_TO, agent), user), keys, later)).toThrow(
      /expired/,
    )
    const future = { ...openPayment(PAY_TO, agent), iat: Math.floor(now.getTime() / 1000) + 3600 }
    expect(() => verifyMandate(rootMandate(future, user), keys, now)).toThrow(/future/)
  })

  it('refuses a disclosure the mandate never uses, and one used twice', () => {
    const mandate = rootMandate(openPayment(PAY_TO, agent), user)
    const [jwt, ...rest] = mandate.split('~')
    const extra = Buffer.from(JSON.stringify(['salt', { id: OTHER }])).toString('base64url')
    expect(() => verifyMandate(`${jwt}~${rest.join('~')}${extra}~`, keys, now)).toThrow(
      /never uses/,
    )
    const first = rest[0] as string
    expect(() => verifyMandate(`${jwt}~${first}~${rest.join('~')}`, keys, now)).toThrow(/repeats/)
  })

  it('refuses a token with a trailing key-binding JWT, and an unsigned one', () => {
    const mandate = rootMandate(openPayment(PAY_TO, agent), user)
    expect(() => verifyMandate(`${mandate}a.b.c`, keys, now)).toThrow(/key-binding/)
    const unsigned = issue(
      { delegate_payload: [disclosed(openPayment(PAY_TO, agent))] },
      user.privateKey,
      { alg: 'none' },
    )
    expect(() => verifyMandate(unsigned, keys, now)).toThrow(/signature/)
  })
})

describe('spend guard under a mandate', () => {
  let dir: string
  let guard: SpendGuard

  const policy = (overrides: Partial<SpendPolicy> = {}): SpendPolicy => ({
    version: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    actions: ['x402'],
    chains: ['base-sepolia'],
    destinations: [PAY_TO, OTHER],
    perTransferCap: '1.00',
    dailyCap: '5.00',
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: 'api.example.com', category: 'quotes' }],
      categoryBudgets: { quotes: '5.00' },
      paymentsPerMinute: 100,
    },
    mandates: { keys: [user.jwk] },
    ...overrides,
  })

  const pay = (
    mandate: string | string[] | undefined,
    amount = '0.05',
    destination = PAY_TO,
    spendGuard = guard,
  ) =>
    spendGuard.authorize({
      action: 'x402',
      chain: 'base-sepolia',
      destination,
      amount,
      url: URL_PAID,
      reason: 'a quote',
      ...(mandate === undefined ? {} : { mandate }),
    } as SpendRequest)

  /** The refusal's rule and, for a mandate, the claim or constraint that refused. */
  async function refusal(payment: Promise<unknown>) {
    try {
      await payment
    } catch (error) {
      if (!isTgbpKitError(error, 'SPEND_POLICY_DENIED')) throw error
      return { rule: error.details.rule, constraint: error.details.constraint }
    }
    throw new Error('the payment was allowed')
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tgbp-mandates-'))
    guard = createSpendGuard({
      policy: policy(),
      ledgerPath: join(dir, 'ledger.jsonl'),
      approver: async () => true,
    })
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('pays inside an open mandate and records it in the ledger', async () => {
    const [payment, checkout] = openPair()
    const entry = await pay([payment, checkout])
    expect(entry?.mandate).toMatchObject({
      type: 'payment',
      stage: 'open',
      hash: mandateHash(payment),
    })
    expect(entry?.mandates).toHaveLength(2)
  })

  it('refuses a payment outside each limit of an open mandate', async () => {
    const at = Math.floor(Date.now() / 1000)
    const cases: [string, [string, string], string, string, string][] = [
      ['payee', openPair(), '0.05', OTHER, 'payment.allowed_payees'],
      ['amount', openPair(), '0.25', PAY_TO, 'payment.amount_range'],
      [
        'currency',
        openPair([], {
          constraints: [
            { type: 'payment.amount_range', currency: 'USD', max: 20 },
            { type: 'payment.reference', conditional_transaction_id: 'x' },
          ],
        }),
        '0.05',
        PAY_TO,
        'payment.amount_range',
      ],
      [
        'time',
        openPair([
          { type: 'payment.execution_date', not_after: new Date((at - 60) * 1000).toISOString() },
        ]),
        '0.05',
        PAY_TO,
        'payment.execution_date',
      ],
    ]
    for (const [limit, mandates, amount, destination, constraint] of cases) {
      expect(await refusal(pay(mandates, amount, destination)), limit).toEqual({
        rule: 'mandate',
        constraint,
      })
    }
  })

  it('refuses an open Payment Mandate without the Checkout Mandate it references', async () => {
    const [payment] = openPair()
    expect(await refusal(pay(payment))).toEqual({
      rule: 'mandate',
      constraint: 'payment.reference',
    })
  })

  it('pays an open mandate once, unless it allows recurrence within its budget', async () => {
    const once = openPair()
    await pay(once)
    expect(await refusal(pay(once))).toEqual({
      rule: 'mandate',
      constraint: 'payment.agent_recurrence',
    })

    const recurring = openPair([
      { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND', max_occurrences: 3 },
      { type: 'payment.budget', currency: 'GBP', max: 0.12 },
    ])
    await pay(recurring)
    await pay(recurring)
    // A third 5p payment would pass three uses, but take the spend to 15p.
    expect(await refusal(pay(recurring))).toEqual({ rule: 'mandate', constraint: 'payment.budget' })
    await pay(recurring, '0.02')
    expect(await refusal(pay(recurring, '0.01'))).toEqual({
      rule: 'mandate',
      constraint: 'payment.agent_recurrence',
    })
  })

  it('lets one open mandate cover a task: its payees, its budget across a restart, its expiry', async () => {
    // What AP2 v0.1 called an Intent Mandate: the person's one approval for a whole task.
    const exp = Math.floor(Date.now() / 1000) + 600
    const task = openPair(
      [
        { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND' },
        { type: 'payment.budget', currency: 'GBP', max: 0.15 },
      ],
      { exp },
    )
    const ledgerPath = join(dir, 'task.jsonl')
    const restart = (now?: () => Date) =>
      createSpendGuard({
        policy: policy(),
        ledgerPath,
        approver: async () => true,
        ...(now ? { now } : {}),
      })

    let current = restart()
    await pay(task, '0.05', PAY_TO, current)
    await pay(task, '0.05', PAY_TO, current)
    expect(await refusal(pay(task, '0.05', OTHER, current))).toEqual({
      rule: 'mandate',
      constraint: 'payment.allowed_payees',
    })
    // A new guard on the same ledger: the 10p already spent still counts.
    current = restart()
    await pay(task, '0.05', PAY_TO, current)
    const over = pay(task, '0.01', PAY_TO, current)
    await expect(over).rejects.toThrow(/over its budget of £0\.15 \(£0\.15 already spent\)/)
    expect(await refusal(over)).toEqual({ rule: 'mandate', constraint: 'payment.budget' })
    current = restart()
    expect(await refusal(pay(task, '0.01', PAY_TO, current))).toEqual({
      rule: 'mandate',
      constraint: 'payment.budget',
    })

    // Past its `exp`, the mandate pays nothing, whatever budget it has left.
    const roomy = openPair(
      [
        { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND' },
        { type: 'payment.budget', currency: 'GBP', max: 1 },
      ],
      { exp },
    )
    const late = restart(() => new Date((exp + 1) * 1000))
    expect(await refusal(pay(roomy, '0.05', PAY_TO, late))).toEqual({
      rule: 'mandate',
      constraint: 'exp',
    })
  })

  it('pays a closed mandate only for its exact payee and amount, and only once', async () => {
    expect(await refusal(pay(closedPair(), '0.05', OTHER))).toEqual({
      rule: 'mandate',
      constraint: 'payee',
    })
    expect(await refusal(pay(closedPair(), '0.04'))).toEqual({
      rule: 'mandate',
      constraint: 'payment_amount',
    })
    const entry = await pay(closedPair())
    expect(entry?.mandate).toMatchObject({ type: 'payment', stage: 'closed' })
    // A second closed mandate for the same transaction is the same payment.
    expect(await refusal(pay(closedPair()))).toEqual({ rule: 'mandate', constraint: 'closed' })
  })

  it('pays a closed Checkout Mandate the person signed, for its merchant and total', async () => {
    expect(await refusal(pay(rootMandate(closedCheckout(PAY_TO, 7), user)))).toEqual({
      rule: 'mandate',
      constraint: 'checkout_jwt',
    })
    const entry = await pay(rootMandate(closedCheckout(PAY_TO, 5), user))
    expect(entry?.mandate).toMatchObject({ type: 'checkout', stage: 'closed' })
  })

  it('pays one transaction once, whether its Checkout or its Payment Mandate comes', async () => {
    const checkout = closedCheckout(PAY_TO, 5)
    await pay(rootMandate(checkout, user))
    const payment = closedPayment(PAY_TO, 5, { transaction_id: checkout.checkout_hash })
    expect(await refusal(pay(rootMandate(payment, user)))).toEqual({
      rule: 'mandate',
      constraint: 'closed',
    })
  })

  it('refuses a mandate that is not valid yet, or pays through a PISP', async () => {
    const later = Math.floor(Date.now() / 1000) + 86_400
    expect(await refusal(pay(rootMandate(closedPayment(PAY_TO, 5, { nbf: later }), user)))).toEqual(
      { rule: 'mandate', constraint: 'nbf' },
    )
    const pisp = { legal_name: 'A PISP Ltd', brand_name: 'A PISP', domain_name: 'pisp.example' }
    expect(await refusal(pay(rootMandate(closedPayment(PAY_TO, 5, { pisp }), user)))).toEqual({
      rule: 'mandate',
      constraint: 'pisp',
    })
  })

  it('refuses a Checkout Mandate alone that sets no amount the person signed', async () => {
    const open = rootMandate(openCheckout(PAY_TO, agent), user)
    for (const mandate of [open, delegate(open, closedCheckout(PAY_TO, 5), agent)]) {
      expect(await refusal(pay(mandate))).toEqual({
        rule: 'mandate',
        constraint: 'payment_mandate',
      })
    }
  })

  it('pays an open mandate once however its disclosures are ordered', async () => {
    const [payment, checkout] = openPair()
    await pay([payment, checkout])
    const [jwt, ...disclosures] = payment.split('~').slice(0, -1)
    expect(disclosures.length).toBeGreaterThan(1)
    const reordered = `${[jwt, ...disclosures.reverse()].join('~')}~`
    expect(await refusal(pay([reordered, checkout]))).toEqual({
      rule: 'mandate',
      constraint: 'payment.agent_recurrence',
    })
  })

  it('refuses a mandate whose holder withheld a disclosure under it', async () => {
    const [, checkout] = openPair()
    const expired = { type: 'payment.execution_date', not_after: '2020-01-01' }
    const mandate = openPayment(PAY_TO, agent, [], {}, mandateHash(checkout))
    ;(mandate.constraints as unknown[]).push(disclosed(expired))
    const payment = rootMandate(mandate, user)
    expect(await refusal(pay([payment, checkout]))).toEqual({
      rule: 'mandate',
      constraint: 'payment.execution_date',
    })
    const stripped = withhold(
      payment,
      (value) => (value as { type?: string }).type === expired.type,
    )
    expect(await refusal(pay([stripped, checkout]))).toEqual({
      rule: 'mandate',
      constraint: 'signature',
    })
  })

  it('refuses an open Payment Mandate with no amount range, or a recurrence with no budget', async () => {
    const [, checkout] = openPair()
    const base = openPayment(PAY_TO, agent, [], {}, mandateHash(checkout))
    const constraints = base.constraints as Record<string, unknown>[]
    const noRange = { ...base, constraints: constraints.slice(1) }
    const noBudget = {
      ...base,
      constraints: [...constraints, { type: 'payment.agent_recurrence', frequency: 'ON_DEMAND' }],
    }
    for (const mandate of [noRange, noBudget]) {
      expect(await refusal(pay([rootMandate(mandate, user), checkout]))).toEqual({
        rule: 'mandate',
        constraint: 'schema',
      })
    }
  })

  it('refuses a malformed mandate as a mandate refusal, never a crash', async () => {
    const md5 = issue(
      { delegate_payload: [closedPayment(PAY_TO, 5)], _sd_alg: 'md5' },
      user.privateKey,
    )
    const proto = issue(
      JSON.parse(
        `{"delegate_payload":[${JSON.stringify(closedPayment(PAY_TO, 5))}],"__proto__":{"exp":1}}`,
      ),
      user.privateKey,
    )
    // A withheld `exp` looks like a decoy digest, so a mandate may carry neither.
    const exp = Buffer.from(JSON.stringify(['salt', 'exp', 1])).toString('base64url')
    const hiddenExp = issue(
      { delegate_payload: [closedPayment(PAY_TO, 5)], _sd: [mandateHash(exp)] },
      user.privateKey,
    )
    for (const mandate of [md5, proto, hiddenExp]) {
      expect(await refusal(pay(mandate))).toMatchObject({ rule: 'mandate' })
    }
    expect(
      await refusal(
        guard.authorize({
          action: 'x402',
          chain: 'base-sepolia',
          destination: PAY_TO,
          amount: '0.05',
          url: URL_PAID,
          reason: 'a quote',
          mandate: 42 as unknown as string,
        }),
      ),
    ).toEqual({ rule: 'mandate', constraint: 'mandate' })
  })

  it('refuses a closed Payment Mandate whose transaction is not the checkout it comes with', async () => {
    const openCheckoutMandate = rootMandate(openCheckout(PAY_TO, agent), user)
    const open = rootMandate(
      openPayment(PAY_TO, agent, [], {}, mandateHash(openCheckoutMandate)),
      user,
    )
    const payment = delegate(open, closedPayment(PAY_TO, 5, { transaction_id: 'another' }), agent)
    const checkout = delegate(openCheckoutMandate, closedCheckout(PAY_TO, 5), agent)
    expect(await refusal(pay([payment, checkout]))).toEqual({
      rule: 'mandate',
      constraint: 'transaction_id',
    })
  })

  it('checks a mandate expiry again after the wait for approval', async () => {
    let clock = new Date()
    const slow = createSpendGuard({
      policy: policy(),
      ledgerPath: join(dir, 'slow.jsonl'),
      now: () => clock,
      approver: async () => {
        clock = new Date(clock.getTime() + 2 * 3_600_000)
        return true
      },
    })
    // The person named no payee, so the guard waits for the owner.
    expect(await refusal(pay(closedPair(5, false), '0.05', PAY_TO, slow))).toEqual({
      rule: 'mandate',
      constraint: 'exp',
    })
  })

  it("still applies the guard's own rules inside a mandate, and names the rule", async () => {
    const tight = createSpendGuard({
      policy: policy({ perTransferCap: '0.03' }),
      ledgerPath: join(dir, 'tight.jsonl'),
      approver: async () => true,
    })
    const error = await pay(openPair(), '0.05', PAY_TO, tight).catch((e: unknown) => e)
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details).toMatchObject({
      rule: 'perTransferCap',
      // The refusal names the mandate, which verified, and never carries its text.
      mandate: { type: 'payment', stage: 'open' },
    })
    expect(JSON.stringify(isTgbpKitError(error) && error.details)).not.toContain('~')
  })

  it('refuses a mandate when the policy trusts no mandate key', async () => {
    const { mandates: _, ...noKeys } = policy()
    const open = createSpendGuard({ policy: noKeys, ledgerPath: join(dir, 'open.jsonl') })
    expect(await refusal(pay(closedChain(), '0.05', PAY_TO, open))).toEqual({
      rule: 'mandate',
      constraint: 'mandate',
    })
  })

  describe('the first payment to a service', () => {
    /** A guard on a fresh ledger whose owner answers `answer`, and how often it was asked. */
    function owner(answer: boolean) {
      const asked = { count: 0 }
      const spendGuard = createSpendGuard({
        policy: policy(),
        ledgerPath: join(dir, `${crypto.randomUUID()}.jsonl`),
        approver: async () => {
          asked.count++
          return answer
        },
      })
      return { spendGuard, asked }
    }

    it('counts a mandate whose signer named the payee as the approval, and asks nobody', async () => {
      const namedCheckout = rootMandate(openCheckout(PAY_TO, agent), user)
      const cases: [string, string | string[]][] = [
        ["an open Payment Mandate's allowed payees", openPair()],
        [
          "an open Checkout Mandate's allowed merchants",
          [
            rootMandate(
              unnamed(openPayment(PAY_TO, agent, [], {}, mandateHash(namedCheckout))),
              user,
            ),
            namedCheckout,
          ],
        ],
        [
          "an open Payment Mandate's preset payee",
          unnamedPair({ payee: { id: PAY_TO, name: 'Quote API' } }),
        ],
        [
          'a closed Payment Mandate the person signed',
          rootMandate(closedPayment(PAY_TO, 5, { exp: hourFromNow() }), user),
        ],
        [
          'a closed Checkout Mandate the person signed',
          rootMandate({ ...closedCheckout(PAY_TO, 5), exp: hourFromNow() }, user),
        ],
      ]
      for (const [name, mandate] of cases) {
        const { spendGuard, asked } = owner(false)
        const entry = await pay(mandate, '0.05', PAY_TO, spendGuard)
        expect(entry, name).toMatchObject({ mandateApproved: true })
        expect(entry, name).not.toHaveProperty('firstPayment')
        expect(inputsOf(entry), name).toMatchObject({
          paid_service_before: false,
          payee_named: true,
        })
        expect(inputsOf(entry)?.payee_named_by, name).toMatchObject({ hash: expect.any(String) })
        expect(inputsOf(entry), name).not.toHaveProperty('approved')
        expect(asked.count, name).toBe(0)
      }
    })

    it('leaves a service paid before to its budgets, under a mandate or not', async () => {
      const { spendGuard, asked } = owner(false)
      await pay(openPair(), '0.05', PAY_TO, spendGuard)
      const entry = await pay(openPair(), '0.05', PAY_TO, spendGuard)
      expect(entry).not.toHaveProperty('mandateApproved')
      expect(entry).not.toHaveProperty('firstPayment')
      expect(inputsOf(entry)).toMatchObject({ paid_service_before: true })
      expect(inputsOf(entry)).not.toHaveProperty('payee_named')
      expect(asked.count).toBe(0)
    })

    it("asks the owner when only the agent's mandate, or none, names the payee", async () => {
      const cases: [string, () => string[]][] = [
        ['a mandate naming no payee', () => unnamedPair()],
        ["a payee named only in the agent's closed mandates", () => closedPair(5, false)],
        // A mandate with no exp never expires, so it never stands in for the owner.
        ['a mandate that never expires', () => [rootMandate(closedPayment(PAY_TO, 5), user)]],
      ]
      for (const [name, mandate] of cases) {
        const no = owner(false)
        const error = await pay(mandate(), '0.05', PAY_TO, no.spendGuard).catch((e: unknown) => e)
        expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details.rule, name).toBe(
          'firstPayment',
        )
        expect(inputsOf(error), name).toMatchObject({ payee_named: false, approved: false })
        expect(String(error), name).toMatch(/no mandate the person signed names its payee/)
        expect(no.asked.count, name).toBe(1)

        const yes = owner(true)
        const entry = await pay(mandate(), '0.05', PAY_TO, yes.spendGuard)
        expect(entry, name).toMatchObject({ firstPayment: true })
        expect(entry, name).not.toHaveProperty('mandateApproved')
        expect(yes.asked.count, name).toBe(1)
      }
    })

    it('never counts a refused mandate as the approval', async () => {
      const stranger = testKey('stranger')
      const cases: [string, string | string[], string, string][] = [
        ['over its amount range', openPair(), '0.25', 'payment.amount_range'],
        [
          'signed by a key the policy does not trust',
          rootMandate(closedPayment(PAY_TO, 5), stranger),
          '0.05',
          'signature',
        ],
      ]
      for (const [name, mandate, amount, constraint] of cases) {
        const { spendGuard, asked } = owner(true)
        const error = await pay(mandate, amount, PAY_TO, spendGuard).catch((e: unknown) => e)
        expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details, name).toMatchObject({
          rule: 'mandate',
          constraint,
        })
        expect(inputsOf(error), name).not.toHaveProperty('payee_named')
        expect(asked.count, name).toBe(0)
      }
      // A payee the mandate does not name is refused, not sent to the owner.
      const { spendGuard, asked } = owner(true)
      expect(await refusal(pay(openPair(), '0.05', OTHER, spendGuard))).toEqual({
        rule: 'mandate',
        constraint: 'payment.allowed_payees',
      })
      expect(asked.count).toBe(0)
    })

    it('re-runs a first payment a mandate approved to the same outcome', () => {
      const ref = { id: 'quote', type: 'payment', stage: 'closed', hash: 'hash' } as const
      const inputs: DecisionInputs = {
        chain: 'base-sepolia',
        checked_at: new Date().toISOString(),
        amount: '0.05',
        spent_today: '0',
        category_spent: '0',
        payments_last_minute: 0,
        paid_service_before: false,
        payee_named: true,
        payee_named_by: ref,
      }
      const receipt = (fields: DecisionInputs, mandate: typeof ref | null = ref) => ({
        payee: { id: PAY_TO },
        url: URL_PAID,
        inputs: fields,
        authority: { mandate },
      })
      expect(rerunDecision(policy(), receipt(inputs))).toEqual({
        outcome: 'authorized',
        rule: 'mandate',
      })
      // A receipt that names no mandate had no mandate approve it.
      expect(() => rerunDecision(policy(), receipt(inputs, null))).toThrow(/names no mandate/)
      expect(
        rerunDecision(policy(), receipt({ ...inputs, payee_named: false, approved: false })),
      ).toEqual({ outcome: 'refused', rule: 'firstPayment' })
      expect(() =>
        rerunDecision(policy(), receipt({ ...inputs, payee_named: 'yes' as unknown as boolean })),
      ).toThrow(/payee_named/)
    })
  })

  it('pays as before without a mandate', async () => {
    const entry = await pay(undefined)
    expect(entry).toMatchObject({ action: 'x402', firstPayment: true })
    expect(entry).not.toHaveProperty('mandate')
  })

  it('refuses a policy whose mandate key is private or not P-256', () => {
    const base = policy()
    expect(() =>
      parseSpendPolicy({ ...base, mandates: { keys: [{ ...user.jwk, d: 'secret' }] } }),
    ).toThrow(/public key/)
    expect(() =>
      parseSpendPolicy({ ...base, mandates: { keys: [{ ...user.jwk, crv: 'P-384' }] } }),
    ).toThrow(/P-256/)
    expect(() => parseSpendPolicy({ ...base, mandates: { keys: [] } })).toThrow(/at least one/)
  })
})
