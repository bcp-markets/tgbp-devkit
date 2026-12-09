/**
 * The checks the spend guard decides an action by, and the re-run of an x402
 * decision from what its receipt recorded.
 *
 * The guard and the re-run call the same checks in the same order, so the
 * same inputs reach the same decision. What the guard learns from outside the
 * spend policy, such as the owner's answer, the credential's status, a
 * mandate's verdict and what the spend ledger holds, is recorded as an input:
 * the re-run takes it as given and re-checks every spend rule against it.
 */
import { formatAmount } from '../amount.js'
import { refusePayee } from '../x402/screening.js'
import type { SpendPolicyRule } from './guard.js'
import {
  isMandateRef,
  LEDGER_CREDENTIAL_STATUSES,
  type LedgerCredential,
  type PayeeScreening,
} from './ledger.js'
import type { MandateRef } from './mandates.js'
import {
  matchService,
  POLICY_DECIMALS,
  type SpendAction,
  type SpendPolicy,
  sameDestination,
  toPolicyUnits,
  type X402Service,
} from './policy.js'

/**
 * What the spend guard decided an action from, beyond the spend policy and the request. A field
 * is absent when the guard decided before it read it. Amounts are pounds at 18 decimals.
 */
export interface DecisionInputs {
  /** The registry chain key the guard checked, such as `base-sepolia`. */
  chain: string
  /** When the guard last checked the policy's expiry, as an ISO 8601 time. */
  checked_at: string
  /** The amount the caps checked. */
  amount?: string
  /** A mandate that refused: before the caps (`verify`) or with them (`limits`), and its constraint. */
  mandate_refusal?: { stage: 'verify' | 'limits'; constraint: string }
  /** The agent credential's status, as the guard last read it. Absent without a credential. */
  credential?: { status: LedgerCredential['status']; unreadable?: true }
  /** Set when the spend ledger could not be read or written. */
  ledger_error?: true
  /** What the spend ledger held as spent in the UTC day, at the last check. */
  spent_today?: string
  /** What the payment's x402 category spent in the last 24 hours, at the last check. */
  category_spent?: string
  /** How many x402 payments the last minute held, at the last check. */
  payments_last_minute?: number
  /** Whether the spend ledger held an earlier payment to the service. */
  paid_service_before?: boolean
  /**
   * A first payment to a service under mandates: whether a mandate the person signed names its
   * payee. When one does, the mandate approves the payment and nobody is asked.
   */
  payee_named?: boolean
  /** The mandate that named the payee: the first SD-JWT of its chain, which the person signed. */
  payee_named_by?: MandateRef
  /** The owner's answer on the first payment to a service. */
  approved?: boolean
}

/** A rule that refused, why, and the details its error carries. */
export interface Refusal {
  rule: SpendPolicyRule
  reason: string
  extra?: Record<string, unknown>
}

/** What a spend ledger holds that the caps check against. */
export interface SpendState {
  spentToday: bigint
  /** An x402 payment only: what its category spent in the last 24 hours. */
  categorySpent?: bigint
  /** An x402 payment only: the x402 payments in the last minute. */
  paymentsLastMinute?: number
}

export function expiryRefusal(policy: SpendPolicy, at: Date): Refusal | undefined {
  if (at.getTime() < Date.parse(policy.expiresAt)) return undefined
  return { rule: 'expiresAt', reason: `the spend policy expired at ${policy.expiresAt}` }
}

export function scopeRefusal(
  policy: SpendPolicy,
  action: SpendAction,
  chain: string,
): Refusal | undefined {
  if (!policy.actions.includes(action)) {
    return { rule: 'actions', reason: `the spend policy does not allow "${action}"` }
  }
  if (!policy.chains.includes(chain)) {
    return { rule: 'chains', reason: `the spend policy does not allow chain "${chain}"` }
  }
  return undefined
}

export function destinationRefusal(policy: SpendPolicy, destination: string): Refusal | undefined {
  if (policy.destinations.some((allowed) => sameDestination(allowed, destination))) return undefined
  return { rule: 'destinations', reason: `"${destination}" is not an allowed destination` }
}

/** The x402 service `url` pays, or the refusal when the policy lists none for it. */
export function serviceOf(
  policy: SpendPolicy,
  url: string,
): { service: X402Service } | { refusal: Refusal } {
  const service = policy.x402 && matchService(policy.x402.services, url)
  if (service !== undefined) return { service }
  return { refusal: { rule: 'services', reason: `${url} is not an approved x402 service` } }
}

export function perTransferRefusal(
  policy: SpendPolicy,
  amount: bigint,
  amountText: string,
): Refusal | undefined {
  if (amount <= toPolicyUnits(policy.perTransferCap)) return undefined
  return {
    rule: 'perTransferCap',
    reason: `${amountText} is over the per-transfer cap of ${policy.perTransferCap}`,
  }
}

/** Whether a credential status lets an action go ahead under `policy`. */
export function credentialAllows(
  policy: SpendPolicy,
  status: LedgerCredential['status'],
  unreadable: boolean,
): boolean {
  if (status === 'active') return true
  return status === 'unreachable' && policy.allowUnreachableCredentialStatus === true && !unreadable
}

/**
 * The cap or budget `amount` would break, given what the spend ledger holds. `mandate` is the
 * refusal of the mandates the payment came with, which ranks after the daily cap.
 */
export function limitRefusal(
  policy: SpendPolicy,
  amount: bigint,
  amountText: string,
  service: X402Service | undefined,
  state: SpendState,
  mandate?: Refusal,
): Refusal | undefined {
  if (state.spentToday + amount > toPolicyUnits(policy.dailyCap)) {
    const spentToday = formatAmount(state.spentToday, POLICY_DECIMALS)
    return {
      rule: 'dailyCap',
      reason: `${amountText} would take today's spend over the daily cap of ${policy.dailyCap} (${spentToday} already spent)`,
      extra: { spentToday },
    }
  }
  if (mandate) return mandate
  const { x402 } = policy
  if (service === undefined || x402 === undefined) return undefined
  if (!Object.hasOwn(x402.categoryBudgets, service.category)) {
    return { rule: 'categoryBudgets', reason: `category "${service.category}" has no budget` }
  }
  const budget = toPolicyUnits(x402.categoryBudgets[service.category] as string)
  const categorySpent = state.categorySpent ?? 0n
  if (categorySpent + amount > budget) {
    const spentText = formatAmount(categorySpent, POLICY_DECIMALS)
    return {
      rule: 'categoryBudgets',
      reason: `${formatAmount(amount, POLICY_DECIMALS)} would take "${service.category}" over its budget of ${formatAmount(budget, POLICY_DECIMALS)} in 24 hours (${spentText} already spent)`,
      extra: { category: service.category, spentInCategory: spentText },
    }
  }
  if ((state.paymentsLastMinute ?? 0) >= x402.paymentsPerMinute) {
    return {
      rule: 'paymentsPerMinute',
      reason: `the spend policy allows ${x402.paymentsPerMinute} x402 payments a minute`,
    }
  }
  return undefined
}

/** A re-run's decision, or the input it needed and the receipt did not record. */
export type Rerun =
  | { outcome: 'authorized' | 'refused'; rule: string }
  | { missing: keyof DecisionInputs | 'inputs' }

/** What a re-run reads from an x402 receipt. */
export interface RerunReceipt {
  payee: { id: string }
  url: string
  screening?: PayeeScreening
  inputs?: DecisionInputs
  /** The mandate the payment was made under, if any. */
  authority?: { mandate: MandateRef | null }
}

/**
 * Re-runs an x402 decision under `policy`: the payee screen the x402 client ran before the guard,
 * then each of the guard's checks on the receipt's recorded inputs. An allowed payment's rule is
 * `firstPayment` when its owner approved it as the first payment to its service, `mandate` when a
 * mandate that names its payee approved it, else `services`.
 */
export function rerunDecision(policy: SpendPolicy, receipt: RerunReceipt): Rerun {
  const refused = (rule: string): Rerun => ({ outcome: 'refused', rule })
  if (receipt.screening) {
    // `allowed` was read off the policy at the screen, so the re-run reads it off this one.
    const screening =
      receipt.screening.verdict === 'unavailable' && receipt.screening.unreadable !== true
        ? { ...receipt.screening, allowed: policy.x402?.allowUnscreenedPayee === true }
        : receipt.screening
    const payee = refusePayee(screening, policy.x402, receipt.url, receipt.payee.id)
    if (payee) return refused(payee.details.rule as string)
  }
  const { inputs } = receipt
  if (!inputs) return { missing: 'inputs' }
  const malformed = malformedInput(inputs)
  if (malformed) throw new Error(`its inputs.${malformed} is malformed`)

  const checkedAt = new Date(inputs.checked_at)
  if (Number.isNaN(checkedAt.getTime())) return { missing: 'checked_at' }
  const early =
    expiryRefusal(policy, checkedAt) ??
    scopeRefusal(policy, 'x402', inputs.chain) ??
    (inputs.mandate_refusal?.stage === 'verify' ? mandateRefused() : undefined) ??
    destinationRefusal(policy, receipt.payee.id)
  if (early) return refused(early.rule)
  const matched = serviceOf(policy, receipt.url)
  if ('refusal' in matched) return refused(matched.refusal.rule)
  if (inputs.amount === undefined) return { missing: 'amount' }
  const amount = toPolicyUnits(inputs.amount)
  const overCap = perTransferRefusal(policy, amount, inputs.amount)
  if (overCap) return refused(overCap.rule)
  const { credential } = inputs
  if (credential && !credentialAllows(policy, credential.status, credential.unreadable === true)) {
    return refused('agentCredential')
  }
  if (inputs.ledger_error) return refused('ledger')

  if (inputs.spent_today === undefined) return { missing: 'spent_today' }
  if (inputs.category_spent === undefined) return { missing: 'category_spent' }
  if (inputs.payments_last_minute === undefined) return { missing: 'payments_last_minute' }
  const limited = limitRefusal(
    policy,
    amount,
    inputs.amount,
    matched.service,
    {
      spentToday: toPolicyUnits(inputs.spent_today),
      categorySpent: toPolicyUnits(inputs.category_spent),
      paymentsLastMinute: inputs.payments_last_minute,
    },
    inputs.mandate_refusal?.stage === 'limits' ? mandateRefused() : undefined,
  )
  if (limited) return refused(limited.rule)

  if (inputs.paid_service_before === undefined) return { missing: 'paid_service_before' }
  if (inputs.paid_service_before) return { outcome: 'authorized', rule: 'services' }
  // Only a payment made under a mandate can have a mandate approve it.
  if (inputs.payee_named && (!receipt.authority?.mandate || !inputs.payee_named_by)) {
    throw new Error('its inputs.payee_named is set, but it names no mandate')
  }
  if (inputs.payee_named) {
    return { outcome: 'authorized', rule: 'mandate' }
  }
  if (inputs.approved === undefined) return { missing: 'approved' }
  return inputs.approved ? { outcome: 'authorized', rule: 'firstPayment' } : refused('firstPayment')
}

/** The first recorded input of the wrong type, so a coerced value never decides a re-run. */
function malformedInput(inputs: DecisionInputs): keyof DecisionInputs | undefined {
  const { credential, mandate_refusal: mandate } = inputs
  const optional = (value: unknown, type: string) => value === undefined || typeof value === type
  const checks: [keyof DecisionInputs, boolean][] = [
    ['chain', typeof inputs.chain === 'string'],
    ['checked_at', typeof inputs.checked_at === 'string'],
    ['amount', optional(inputs.amount, 'string')],
    ['spent_today', optional(inputs.spent_today, 'string')],
    ['category_spent', optional(inputs.category_spent, 'string')],
    [
      'payments_last_minute',
      inputs.payments_last_minute === undefined ||
        (Number.isSafeInteger(inputs.payments_last_minute) && inputs.payments_last_minute >= 0),
    ],
    ['paid_service_before', optional(inputs.paid_service_before, 'boolean')],
    ['payee_named', optional(inputs.payee_named, 'boolean')],
    ['payee_named_by', inputs.payee_named_by === undefined || isMandateRef(inputs.payee_named_by)],
    ['approved', optional(inputs.approved, 'boolean')],
    ['ledger_error', inputs.ledger_error === undefined || inputs.ledger_error === true],
    [
      'credential',
      credential === undefined ||
        (typeof credential === 'object' &&
          credential !== null &&
          (LEDGER_CREDENTIAL_STATUSES as readonly unknown[]).includes(credential.status) &&
          (credential.unreadable === undefined || credential.unreadable === true)),
    ],
    [
      'mandate_refusal',
      mandate === undefined ||
        (typeof mandate === 'object' &&
          mandate !== null &&
          (mandate.stage === 'verify' || mandate.stage === 'limits') &&
          typeof mandate.constraint === 'string'),
    ],
  ]
  return checks.find(([, ok]) => !ok)?.[0]
}

/** A mandate's refusal, as the re-run sees it: the guard recorded it as an input. */
function mandateRefused(): Refusal {
  return { rule: 'mandate', reason: 'a mandate refused it' }
}

const recorded = new WeakMap<object, DecisionInputs>()

/** Attaches the inputs a decision was made from to its ledger entry or its refusal. */
export function attachInputs<T>(value: T, inputs: DecisionInputs): T {
  if (typeof value === 'object' && value !== null) recorded.set(value, { ...inputs })
  return value
}

/**
 * The inputs the kit's spend guard attached to a ledger entry or a refusal, if it did. They attach
 * to the object itself, so a guard that wraps the kit's guard keeps them only by returning the
 * same entry and throwing the same error.
 */
export function inputsOf(value: unknown): DecisionInputs | undefined {
  return typeof value === 'object' && value !== null ? recorded.get(value) : undefined
}
