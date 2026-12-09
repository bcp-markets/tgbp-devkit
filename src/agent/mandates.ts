/**
 * AP2 v0.2 mandates: what a person signed to let an agent pay. The kit only
 * verifies them; it never makes or signs one.
 *
 * A mandate arrives as a compact SD-JWT, or as a delegation chain of them
 * joined by `~~`. Its root must verify under one of the spend policy's
 * `mandates.keys`. Each hop is a Checkout Mandate or a Payment Mandate, open
 * (the person's limits, signed in advance) or closed (one exact payment).
 *
 * The spend guard checks a payment against every mandate passed with it, as
 * well as against its own rules. Either can refuse.
 *
 * One approval for a whole task, which AP2 v0.1 called an Intent Mandate, is
 * an open Payment Mandate in v0.2: "AP2 defines two Mandate types: Checkout
 * Mandate and Payment Mandate" (https://ap2-protocol.org/ap2/specification/,
 * "Mandates"). In the "Autonomous (Human Not Present)" flow of that page, the
 * person signs open mandates whose `exp` should be "the smallest value that
 * will allow the Shopping Agent to complete the assigned task". Its
 * constraints set the task's limits (https://ap2-protocol.org/ap2/payment_mandate/,
 * "Mandate Schema"): `payment.allowed_payees` whom it pays,
 * `payment.budget` its total across the task, `payment.agent_recurrence` how
 * often the agent may use it, and `payment.execution_date` its time window.
 */
import type { KeyObject } from 'node:crypto'

import { POLICY_DECIMALS, sameDestination, toPolicyUnits } from './policy.js'
import {
  isRecord,
  parseChain,
  quoted,
  sdHash,
  serialize,
  type VerifiedHop,
  verifyChain,
} from './sdjwt.js'

export type MandateType = 'checkout' | 'payment'
export type MandateStage = 'open' | 'closed'

/** Names one mandate: what a receipt and the spend ledger record. */
export interface MandateRef {
  /**
   * A closed Payment Mandate's `transaction_id`, a closed Checkout Mandate's
   * `checkout_hash`, or an open mandate's `hash`: AP2 gives open mandates no id.
   */
  id: string
  type: MandateType
  stage: MandateStage
  /** The base64url hash of the mandate's SD-JWT as presented, as AP2 computes `sd_hash`. */
  hash: string
}

/** One verified mandate: every hop of its chain, root first. */
export interface VerifiedMandate {
  hops: MandateHop[]
}

export interface MandateHop {
  ref: MandateRef
  /** The mandate's claims, every disclosure applied. */
  claims: Record<string, unknown>
  /** When the hop expires, epoch milliseconds: the earlier `exp` of its SD-JWT and its mandate. */
  expires?: number
}

/** Why a mandate refused a payment: the AP2 claim or constraint that failed, and how. */
export interface MandateRefusal {
  constraint: string
  reason: string
  /** The mandate hop that refused, when one did. */
  mandate?: MandateRef
}

/** The payment a mandate is checked against. */
export interface MandatePayment {
  /** The payee address. */
  payee: string
  /** The amount, at `POLICY_DECIMALS`. */
  amount: bigint
  at: Date
}

/** A record of an earlier payment: when it was made, how much, and under which mandates. */
export interface MandateUse {
  at: string
  amount: string
  mandates?: MandateRef[]
}

const VCT: Record<string, { type: MandateType; stage: MandateStage }> = {
  'mandate.payment.open.1': { type: 'payment', stage: 'open' },
  'mandate.payment.1': { type: 'payment', stage: 'closed' },
  'mandate.checkout.open.1': { type: 'checkout', stage: 'open' },
  'mandate.checkout.1': { type: 'checkout', stage: 'closed' },
}
const FREQUENCIES = [
  'ON_DEMAND',
  'DAILY',
  'WEEKLY',
  'BIWEEKLY',
  'MONTHLY',
  'QUARTERLY',
  'ANNUALLY',
] as const
/** A mandate stamped this far in the future still verifies, for clock skew. */
const IAT_SKEW_SECONDS = 300
/** The longest mandate id the kit records: an id goes into every ledger line and receipt. */
const MAX_ID_LENGTH = 256
/** Pence at `POLICY_DECIMALS`. */
const PENNY = 10n ** BigInt(POLICY_DECIMALS - 2)
/** The most mandates one payment takes: a Payment Mandate and the Checkout Mandate it references. */
export const MAX_MANDATES = 2
/** The longest mandate the kit reads, in characters. */
export const MAX_MANDATE_LENGTH = 20_000

class Refused extends Error {
  constructor(
    readonly constraint: string,
    reason: string,
  ) {
    super(reason)
  }
}

/**
 * Verifies one mandate: its chain's signatures, the AP2 schema of each hop,
 * the order of its hops, and their `iat` and `exp`. Throws a refusal.
 */
export function verifyMandate(
  text: string,
  keys: readonly KeyObject[],
  now: Date,
): VerifiedMandate {
  if (typeof text !== 'string' || text.length > MAX_MANDATE_LENGTH) {
    throw new Refused(
      'mandate',
      `a mandate must be a string of at most ${MAX_MANDATE_LENGTH} characters`,
    )
  }
  let verified: VerifiedHop[]
  try {
    verified = verifyChain(parseChain(text), keys)
  } catch (error) {
    throw new Refused('signature', error instanceof Error ? error.message : String(error))
  }
  const hops = verified.map((hop) => {
    try {
      return readHop(hop, now)
    } catch (error) {
      if (error instanceof Refused) throw error
      throw new Refused('schema', error instanceof Error ? error.message : String(error))
    }
  })
  for (const [index, hop] of hops.entries()) {
    if (hop.ref.type !== hops[0]?.ref.type) {
      throw new Refused('vct', 'a mandate chain mixes Checkout and Payment Mandates')
    }
    // A closed mandate names one payment and no next key, so nothing follows it.
    if (hop.ref.stage === 'closed' && index !== hops.length - 1) {
      throw new Refused('vct', 'a closed mandate must be the last in its chain')
    }
  }
  return { hops }
}

/** Reads a refusal out of anything `verifyMandate` or `checkMandates` threw. */
export function mandateRefusal(error: unknown): MandateRefusal | undefined {
  return error instanceof Refused
    ? { constraint: error.constraint, reason: error.message }
    : undefined
}

/** The mandate a receipt names: the Payment Mandate's last hop, else the Checkout Mandate's. */
export function authorityOf(mandates: readonly VerifiedMandate[]): MandateRef | undefined {
  const last = (mandate: VerifiedMandate | undefined) => mandate?.hops.at(-1)?.ref
  return last(mandates.find((m) => last(m)?.type === 'payment') ?? mandates[0])
}

/**
 * The mandate the person signed that names `payee`, if any: an open mandate in
 * `payment.allowed_payees`, `checkout.allowed_merchants` or an open Payment Mandate's preset
 * `payee`, a closed one in its `payee` or its checkout's merchant. Only a chain's first hop counts:
 * the person signed it under a key the spend policy trusts, and the agent signed every hop after
 * it, so only the first shows what the person chose. It must expire, so it cannot stand in for the
 * owner's approval for ever.
 */
export function payeeNamedBy(
  mandates: readonly VerifiedMandate[],
  payee: string,
): MandateRef | undefined {
  const named = (merchant: unknown) =>
    isRecord(merchant) && typeof merchant.id === 'string' && sameDestination(merchant.id, payee)
  return mandates.find((mandate) => {
    const root = mandate.hops[0]
    if (root?.expires === undefined) return false
    const { claims, ref } = root
    if (ref.stage === 'closed') {
      if (ref.type === 'payment') return named(claims.payee)
      try {
        return named(jwtPayload(claims.checkout_jwt as string).merchant)
      } catch (error) {
        // A checkout the kit cannot read names nobody; anything else is a bug, so it throws.
        if (error instanceof Refused) return false
        throw error
      }
    }
    // Only an open Payment Mandate's preset payee is checked against the payment.
    if (ref.type === 'payment' && named(claims.payee)) return true
    return (claims.constraints as Record<string, unknown>[]).some(
      (constraint) =>
        (constraint.type === 'payment.allowed_payees' ||
          constraint.type === 'checkout.allowed_merchants') &&
        (constraint.allowed as unknown[]).some(named),
    )
  })?.hops[0]?.ref
}

/** Every hop of every mandate, for the spend ledger. */
export function hopsOf(mandates: readonly VerifiedMandate[]): MandateRef[] {
  return mandates.flatMap((mandate) => mandate.hops.map((hop) => hop.ref))
}

/**
 * Checks `payment` against every mandate, given the earlier payments in
 * `history`. Returns the first refusal, or undefined when every mandate
 * allows it.
 */
export function checkMandates(
  mandates: readonly VerifiedMandate[],
  payment: MandatePayment,
  history: readonly MandateUse[],
): MandateRefusal | undefined {
  const payments = mandates.filter((m) => m.hops[0]?.ref.type === 'payment')
  const checkouts = mandates.filter((m) => m.hops[0]?.ref.type === 'checkout')
  if (mandates.length === 0 || mandates.length > MAX_MANDATES) {
    return { constraint: 'mandate', reason: `pass 1 to ${MAX_MANDATES} mandates` }
  }
  if (payments.length > 1 || checkouts.length > 1) {
    return { constraint: 'mandate', reason: 'pass at most one Payment and one Checkout Mandate' }
  }
  const [checkout] = checkouts
  // Alone, a Checkout Mandate sets an amount only when the person signed its closed checkout:
  // an open one limits merchants and line items, and the agent writes the checkout it closes.
  if (
    payments.length === 0 &&
    checkout !== undefined &&
    (checkout.hops.length !== 1 || checkout.hops[0]?.ref.stage !== 'closed')
  ) {
    return {
      constraint: 'payment_mandate',
      reason:
        'this Checkout Mandate sets no amount the person signed: pass the Payment Mandate with it',
      ...(checkout.hops.at(-1) ? { mandate: checkout.hops.at(-1)?.ref } : {}),
    }
  }
  for (const mandate of mandates) {
    // The last hop first: a closed mandate's exact terms say most about a refusal.
    for (const hop of [...mandate.hops].reverse()) {
      try {
        checkHop(hop, payment, history, { checkouts })
      } catch (error) {
        if (error instanceof Refused) {
          return { constraint: error.constraint, reason: error.message, mandate: hop.ref }
        }
        // A bug or an impossible value, not a verdict: refuse, so it never pays.
        const reason = error instanceof Error ? error.message : String(error)
        return {
          constraint: 'mandate',
          reason: `the kit could not check the mandate: ${quoted(reason)}`,
          mandate: hop.ref,
        }
      }
    }
  }
  return undefined
}

interface HopContext {
  /** The Checkout Mandates passed with the payment. */
  checkouts: VerifiedMandate[]
}

function checkHop(
  hop: MandateHop,
  payment: MandatePayment,
  history: readonly MandateUse[],
  context: HopContext,
): void {
  const { claims, ref } = hop
  // Checked again here, under the ledger lock, after any wait for the owner's approval.
  if (hop.expires !== undefined && payment.at.getTime() >= hop.expires) {
    throw new Refused('exp', `the mandate expired at ${new Date(hop.expires).toISOString()}`)
  }
  // By id: the signed part of a mandate, which no reordering or re-encoding of it changes.
  // Not by type: a closed Payment Mandate's transaction_id is its closed checkout's
  // checkout_hash, and the two name one payment.
  const uses = history.filter((use) =>
    use.mandates?.some((used) => used.stage === ref.stage && used.id === ref.id),
  )
  if (ref.stage === 'closed') {
    if (uses.length > 0) {
      throw new Refused(
        'closed',
        `the closed ${ref.type} mandate ${quoted(ref.id)} has already paid once`,
      )
    }
    if (ref.type === 'payment') checkClosedPayment(claims, payment, context)
    else checkClosedCheckout(claims, payment)
    return
  }
  const constraints = claims.constraints as Record<string, unknown>[]
  for (const constraint of constraints) checkConstraint(constraint, payment, uses, context)
  if (ref.type === 'payment') {
    checkPreset(claims, payment)
    // AP2 lets an agent present an open mandate again only with a recurrence constraint.
    if (!constraints.some((c) => c.type === 'payment.agent_recurrence') && uses.length > 0) {
      throw new Refused(
        'payment.agent_recurrence',
        'the open Payment Mandate has already paid once and allows no recurrence',
      )
    }
  }
}

function checkConstraint(
  constraint: Record<string, unknown>,
  payment: MandatePayment,
  uses: readonly MandateUse[],
  context: HopContext,
): void {
  const type = constraint.type as string
  switch (type) {
    case 'payment.allowed_payees':
    case 'checkout.allowed_merchants': {
      const allowed = constraint.allowed as Record<string, unknown>[]
      if (!allowed.some((merchant) => sameDestination(merchant.id as string, payment.payee))) {
        throw new Refused(
          type,
          `the payee ${payment.payee} is not among the mandate's allowed merchants`,
        )
      }
      return
    }
    case 'payment.amount_range': {
      requireGbp(type, constraint.currency)
      const max = BigInt(constraint.max as number) * PENNY
      const min = constraint.min === undefined ? 0n : BigInt(constraint.min as number) * PENNY
      if (payment.amount > max)
        throw new Refused(
          type,
          `${pounds(payment.amount)} is over the mandate's maximum of ${pounds(max)}`,
        )
      if (payment.amount < min)
        throw new Refused(
          type,
          `${pounds(payment.amount)} is under the mandate's minimum of ${pounds(min)}`,
        )
      return
    }
    case 'payment.execution_date': {
      const at = payment.at.getTime()
      if (constraint.not_before !== undefined && at < instant(type, constraint.not_before)) {
        throw new Refused(
          type,
          `the mandate allows no payment before ${quoted(constraint.not_before)}`,
        )
      }
      if (constraint.not_after !== undefined && at > instant(type, constraint.not_after, true)) {
        throw new Refused(
          type,
          `the mandate allows no payment after ${quoted(constraint.not_after)}`,
        )
      }
      return
    }
    case 'payment.budget': {
      // "the requested amount plus the total sum of amounts from previously closed Payment
      // Mandates MUST be less than or equal to `max`" (payment_mandate page, "Budget"). Each payment
      // the guard allowed under this mandate counts as one of those, from the spend ledger, so a
      // new guard on the same ledger counts them too.
      requireGbp(type, constraint.currency)
      const max = majorUnits(type, constraint.max as number)
      const spent = uses.reduce((total, use) => total + toPolicyUnits(use.amount), 0n)
      if (spent + payment.amount > max) {
        throw new Refused(
          type,
          `${pounds(payment.amount)} would take the mandate over its budget of ${pounds(max)} (${pounds(spent)} already spent)`,
        )
      }
      return
    }
    case 'payment.agent_recurrence': {
      const max = constraint.max_occurrences as number | undefined
      if (max !== undefined && uses.length >= max) {
        throw new Refused(type, `the mandate allows ${max} payments, and ${uses.length} were made`)
      }
      if (uses.length === 0) return
      const last = uses.reduce((latest, use) => Math.max(latest, Date.parse(use.at)), 0)
      const next = nextAllowed(last, constraint.frequency as (typeof FREQUENCIES)[number])
      if (!Number.isFinite(next)) {
        throw new Refused(type, "the mandate's last payment has no time the kit can count from")
      }
      if (payment.at.getTime() < next) {
        throw new Refused(
          type,
          `the mandate allows one payment ${String(constraint.frequency).toLowerCase()}; the next may be made at ${new Date(next).toISOString()}`,
        )
      }
      return
    }
    case 'payment.reference': {
      const open = context.checkouts.map((mandate) => mandate.hops[0]?.ref)
      if (
        !open.some(
          (ref) => ref?.stage === 'open' && ref.hash === constraint.conditional_transaction_id,
        )
      ) {
        throw new Refused(
          type,
          'pass the open Checkout Mandate this Payment Mandate references with it',
        )
      }
      return
    }
    case 'checkout.line_items':
      // In AP2 the merchant checks line items against its cart. An x402 payment has no cart.
      return
    default:
      // Payment instruments and PISPs: a tGBP payment over x402 has neither, so nothing can match.
      throw new Refused(
        type,
        `the kit cannot check ${quoted(type)} against a tGBP payment over x402`,
      )
  }
}

/** An open Payment Mandate's preset claims: set once, the payment must match them. */
function checkPreset(claims: Record<string, unknown>, payment: MandatePayment): void {
  if (claims.payee !== undefined)
    checkPayee('payee', claims.payee as Record<string, unknown>, payment)
  if (claims.payment_amount !== undefined) {
    checkAmount('payment_amount', claims.payment_amount as Record<string, unknown>, payment)
  }
  if (claims.execution_date !== undefined) checkExecutionDate(claims.execution_date, payment)
  for (const field of ['payment_instrument', 'pisp'] as const) {
    if (claims[field] !== undefined) {
      throw new Refused(
        field,
        `the kit cannot match a mandate's ${field} to a tGBP payment over x402`,
      )
    }
  }
}

function checkClosedPayment(
  claims: Record<string, unknown>,
  payment: MandatePayment,
  context: HopContext,
): void {
  checkPayee('payee', claims.payee as Record<string, unknown>, payment)
  checkAmount('payment_amount', claims.payment_amount as Record<string, unknown>, payment)
  // A tGBP payment over x402 goes through no payment initiation service provider.
  if (claims.pisp !== undefined) {
    throw new Refused('pisp', 'the kit cannot pay through a payment initiation service provider')
  }
  if (claims.execution_date !== undefined) checkExecutionDate(claims.execution_date, payment)
  // AP2 makes transaction_id the closed checkout's checkout_hash.
  const checkout = context.checkouts[0]?.hops.at(-1)?.ref
  if (checkout?.stage === 'closed' && checkout.id !== claims.transaction_id) {
    throw new Refused(
      'transaction_id',
      "the Payment Mandate's transaction_id is not the Checkout Mandate's checkout_hash",
    )
  }
}

/** A closed Checkout Mandate: the merchant and total in the checkout JWT it carries. */
function checkClosedCheckout(claims: Record<string, unknown>, payment: MandatePayment): void {
  const checkout = jwtPayload(claims.checkout_jwt as string)
  if (!isRecord(checkout.merchant))
    throw new Refused('checkout_jwt', 'the checkout names no merchant')
  checkPayee('checkout_jwt', checkout.merchant, payment)
  const total = Array.isArray(checkout.totals)
    ? checkout.totals.filter((entry) => isRecord(entry) && entry.type === 'total')
    : []
  if (total.length !== 1 || !isRecord(total[0]))
    throw new Refused('checkout_jwt', 'the checkout needs exactly one total')
  checkAmount('checkout_jwt', { amount: total[0].amount, currency: checkout.currency }, payment)
}

function checkPayee(
  field: string,
  merchant: Record<string, unknown>,
  payment: MandatePayment,
): void {
  if (typeof merchant.id !== 'string' || !sameDestination(merchant.id, payment.payee)) {
    throw new Refused(field, `the mandate pays ${quoted(merchant.id)}, not ${payment.payee}`)
  }
}

function checkAmount(
  field: string,
  amount: Record<string, unknown>,
  payment: MandatePayment,
): void {
  requireGbp(field, amount.currency)
  if (!Number.isSafeInteger(amount.amount))
    throw new Refused(field, 'an amount must be whole pence')
  const expected = BigInt(amount.amount as number) * PENNY
  if (payment.amount !== expected) {
    throw new Refused(
      field,
      `the mandate pays exactly ${pounds(expected)}, not ${pounds(payment.amount)}`,
    )
  }
}

function checkExecutionDate(value: unknown, payment: MandatePayment): void {
  // The kit pays now: a payment dated later is not due yet.
  if (payment.at.getTime() < instant('execution_date', value)) {
    throw new Refused('execution_date', `the mandate's payment is not due until ${quoted(value)}`)
  }
}

/** The ref and claims of one verified hop, after its schema and time checks. */
function readHop(hop: VerifiedHop, now: Date): MandateHop {
  const items = hop.claims.delegate_payload
  if (!Array.isArray(items) || items.length !== 1 || !isRecord(items[0])) {
    throw new Refused(
      'delegate_payload',
      'each SD-JWT must carry exactly one mandate in delegate_payload',
    )
  }
  const claims = items[0]
  const kind = typeof claims.vct === 'string' ? VCT[claims.vct] : undefined
  if (kind === undefined)
    throw new Refused('vct', `${quoted(claims.vct)} is not an AP2 v0.2 mandate type`)
  for (const holder of [hop.claims, claims]) checkTimes(holder, now)
  const sdAlg = hop.token.payload._sd_alg
  // The hash AP2 chains hops by: the SD-JWT as presented.
  const hash = sdHash(serialize(hop.token), sdAlg)
  checkSchema(claims, kind.type, kind.stage)
  // AP2 gives an open mandate no id. The hash of its signed header and payload is one the
  // holder cannot change: reordering its disclosures or re-encoding its signature changes `hash`.
  const signed = hop.token.jwt.slice(0, hop.token.jwt.lastIndexOf('.'))
  const id =
    kind.stage === 'open'
      ? sdHash(signed, sdAlg)
      : kind.type === 'payment'
        ? (claims.transaction_id as string)
        : (claims.checkout_hash as string)
  if (id.length > MAX_ID_LENGTH) {
    throw schema(`a mandate id must be at most ${MAX_ID_LENGTH} characters`)
  }
  if (kind.type === 'checkout' && kind.stage === 'closed') {
    const actual = sdHash(claims.checkout_jwt as string, hop.token.payload._sd_alg)
    if (actual !== claims.checkout_hash)
      throw new Refused('checkout_hash', 'checkout_hash is not the hash of checkout_jwt')
  }
  const expiries = [hop.claims.exp, claims.exp].filter((exp) => typeof exp === 'number')
  return {
    ref: { id, type: kind.type, stage: kind.stage, hash },
    claims,
    ...(expiries.length > 0 ? { expires: Math.min(...expiries) * 1000 } : {}),
  }
}

function checkTimes(claims: Record<string, unknown>, now: Date): void {
  const seconds = now.getTime() / 1000
  for (const name of ['iat', 'nbf', 'exp'] as const) {
    if (claims[name] !== undefined && !Number.isSafeInteger(claims[name])) {
      throw new Refused(name, `"${name}" must be a whole number of seconds`)
    }
  }
  if (typeof claims.exp === 'number' && seconds >= claims.exp) {
    throw new Refused('exp', `the mandate expired at ${new Date(claims.exp * 1000).toISOString()}`)
  }
  if (typeof claims.iat === 'number' && claims.iat > seconds + IAT_SKEW_SECONDS) {
    throw new Refused('iat', 'the mandate was issued in the future')
  }
  if (typeof claims.nbf === 'number' && claims.nbf > seconds + IAT_SKEW_SECONDS) {
    throw new Refused(
      'nbf',
      `the mandate is not valid before ${new Date(claims.nbf * 1000).toISOString()}`,
    )
  }
}

// ── Schema: the AP2 v0.2 JSON schemas, as checks ─────────────────────────

function checkSchema(
  claims: Record<string, unknown>,
  type: MandateType,
  stage: MandateStage,
): void {
  if (stage === 'open') {
    if (!isRecord(claims.cnf)) throw schema('an open mandate needs "cnf"')
    if (!Array.isArray(claims.constraints)) throw schema('an open mandate needs "constraints"')
    for (const constraint of claims.constraints) checkConstraintSchema(constraint, type)
    const types = claims.constraints.map((c) => (c as Record<string, unknown>).type)
    const required =
      type === 'payment' ? ['payment.reference', 'payment.amount_range'] : ['checkout.line_items']
    // AP2's reference SDK refuses a recurrence without both an amount range and a budget.
    if (types.includes('payment.agent_recurrence')) required.push('payment.budget')
    for (const name of required) {
      if (!types.includes(name)) throw schema(`an open ${type} mandate needs a ${name} constraint`)
    }
    if (type === 'payment') {
      optional(claims, 'payee', merchant)
      optional(claims, 'payment_amount', amount)
      optional(claims, 'payment_instrument', instrument)
      optional(claims, 'pisp', pisp)
      optional(claims, 'execution_date', string)
      optional(claims, 'risk_data', isRecord)
    }
    return
  }
  if (type === 'payment') {
    required(claims, 'transaction_id', string)
    required(claims, 'payee', merchant)
    required(claims, 'payment_amount', amount)
    required(claims, 'payment_instrument', instrument)
    optional(claims, 'pisp', pisp)
    optional(claims, 'execution_date', string)
    optional(claims, 'risk_data', isRecord)
  } else {
    required(claims, 'checkout_jwt', string)
    required(claims, 'checkout_hash', string)
  }
}

function checkConstraintSchema(constraint: unknown, type: MandateType): void {
  if (!isRecord(constraint) || typeof constraint.type !== 'string')
    throw schema('a constraint needs a "type"')
  const name = constraint.type
  if (!name.startsWith(`${type}.`)) throw schema(`a ${type} mandate cannot carry ${name}`)
  const field = (key: string, check: (value: unknown) => boolean, isOptional = false) =>
    isOptional ? optional(constraint, key, check, name) : required(constraint, key, check, name)
  switch (name) {
    case 'payment.allowed_payees':
    case 'checkout.allowed_merchants':
      field('allowed', listOf(merchant))
      break
    case 'payment.allowed_payment_instruments':
      field('allowed', listOf(instrument))
      break
    case 'payment.allowed_pisps':
      field('allowed', listOf(pisp))
      break
    case 'payment.amount_range':
      field('currency', string)
      field('max', Number.isSafeInteger)
      field('min', Number.isSafeInteger, true)
      break
    case 'payment.budget':
      field('currency', string)
      field('max', (value) => typeof value === 'number' && Number.isFinite(value))
      break
    case 'payment.agent_recurrence':
      field('frequency', (value) => (FREQUENCIES as readonly unknown[]).includes(value))
      field('max_occurrences', Number.isSafeInteger, true)
      break
    case 'payment.execution_date':
      field('not_before', string, true)
      field('not_after', string, true)
      break
    case 'payment.reference':
      field('conditional_transaction_id', string)
      break
    case 'checkout.line_items':
      field('items', (items) => Array.isArray(items) && items.length > 0 && items.every(lineItem))
      break
    default:
      // AP2: an unknown constraint fails.
      throw new Refused(name, `"${name}" is not an AP2 v0.2 constraint`)
  }
}

const string = (value: unknown) => typeof value === 'string'
const listOf = (check: (value: unknown) => boolean) => (value: unknown) =>
  Array.isArray(value) && value.every(check)
const merchant = (value: unknown) =>
  isRecord(value) &&
  string(value.id) &&
  string(value.name) &&
  (value.website === undefined || string(value.website))
const amount = (value: unknown) =>
  isRecord(value) && Number.isSafeInteger(value.amount) && string(value.currency)
const instrument = (value: unknown) =>
  isRecord(value) &&
  string(value.id) &&
  string(value.type) &&
  (value.description === undefined || string(value.description))
const pisp = (value: unknown) =>
  isRecord(value) &&
  string(value.legal_name) &&
  string(value.brand_name) &&
  string(value.domain_name)
const lineItem = (value: unknown) =>
  isRecord(value) &&
  string(value.id) &&
  listOf((item) => isRecord(item) && string(item.id) && string(item.title))(
    value.acceptable_items,
  ) &&
  Number.isSafeInteger(value.quantity) &&
  (value.quantity as number) > 0

function required(
  claims: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
  where = 'mandate',
): void {
  if (claims[key] === undefined) throw schema(`${where} needs "${key}"`)
  optional(claims, key, check, where)
}

function optional(
  claims: Record<string, unknown>,
  key: string,
  check: (value: unknown) => boolean,
  where = 'mandate',
): void {
  if (claims[key] !== undefined && !check(claims[key]))
    throw schema(`${where} has a malformed "${key}"`)
}

function schema(reason: string): Refused {
  return new Refused('schema', reason)
}

// ── Helpers ──────────────────────────────────────────────────────────────

function requireGbp(field: string, currency: unknown): void {
  if (currency !== 'GBP')
    throw new Refused(field, `the mandate is in ${quoted(currency)}; tGBP pays in GBP`)
}

/**
 * A budget's `max`, at `POLICY_DECIMALS`. AP2 gives it in pounds, where
 * `amount_range` is in pence: its reference SDK compares `int(max * 100)`.
 */
function majorUnits(field: string, value: number): bigint {
  const text = String(value)
  try {
    if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error(text)
    return toPolicyUnits(text)
  } catch {
    throw new Refused(field, `the budget ${quoted(text)} is not a whole number of pence`)
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/

/**
 * An ISO 8601 date, or a time with its offset, as epoch milliseconds. A date
 * is its first moment in UTC, or its last when `end` is set. Anything else refuses.
 */
function instant(field: string, value: unknown, end = false): number {
  const text = typeof value === 'string' ? value : ''
  const date = ISO_DATE.test(text)
  const ms = date || ISO_TIME.test(text) ? Date.parse(text) : Number.NaN
  if (Number.isNaN(ms)) {
    throw new Refused(field, `${quoted(value)} is not an ISO 8601 date, or a time with an offset`)
  }
  return date && end ? ms + 86_400_000 - 1 : ms
}

/** When the next payment may be made after one at `last`, epoch milliseconds. */
function nextAllowed(last: number, frequency: (typeof FREQUENCIES)[number]): number {
  const day = 86_400_000
  const months = { MONTHLY: 1, QUARTERLY: 3, ANNUALLY: 12 } as const
  switch (frequency) {
    case 'ON_DEMAND':
      return last
    case 'DAILY':
      return last + day
    case 'WEEKLY':
      return last + 7 * day
    case 'BIWEEKLY':
      return last + 14 * day
    default: {
      const next = new Date(last)
      next.setUTCMonth(next.getUTCMonth() + months[frequency])
      return next.getTime()
    }
  }
}

/** The payload of a compact JWT, unverified: the mandate's own signature covers it. */
function jwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split('.')
  if (payload.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(payload[1] as string)) {
    throw new Refused('checkout_jwt', 'checkout_jwt is not a compact JWT')
  }
  try {
    const value = JSON.parse(Buffer.from(payload[1] as string, 'base64url').toString('utf8'))
    if (isRecord(value)) return value
  } catch {
    // Refused below.
  }
  throw new Refused('checkout_jwt', "checkout_jwt's payload is not a JSON object")
}

function pounds(amount: bigint): string {
  const pence = amount / PENNY
  const rest = amount % PENNY
  return `£${pence / 100n}.${String(pence % 100n).padStart(2, '0')}${rest === 0n ? '' : '+'}`
}
