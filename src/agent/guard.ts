/**
 * The spend guard checks an action against a spend policy before anything is
 * signed or sent. It refuses with `SPEND_POLICY_DENIED` and names the rule.
 *
 * It runs in your process, so it binds an agent that can only reach tGBP
 * through it. Anyone holding the API key or the wallet key directly can
 * bypass it.
 */
import { formatAmount } from '../amount.js'
import { TgbpKitError } from '../errors.js'
import {
  CredentialStatusChecker,
  decodeAgentCredential,
  MalformedCredential,
} from './credential.js'
import {
  attachInputs,
  credentialAllows,
  type DecisionInputs,
  destinationRefusal,
  expiryRefusal,
  limitRefusal,
  perTransferRefusal,
  type Refusal,
  type SpendState,
  scopeRefusal,
  serviceOf,
} from './decision.js'
import {
  type LedgerCredential,
  type LedgerEntry,
  type LedgerRecord,
  malformedSwapField,
  type PayeeScreening,
  parseEntry,
  type ReserveResult,
  SpendLedger,
  sumDay,
  utcDay,
} from './ledger.js'
import {
  authorityOf,
  checkMandates,
  hopsOf,
  MAX_MANDATES,
  type MandateRef,
  mandateRefusal,
  payeeNamedBy,
  type VerifiedMandate,
  verifyMandate,
} from './mandates.js'
import {
  POLICY_DECIMALS,
  parseSpendPolicy,
  type SpendAction,
  type SpendPolicy,
  toPolicyUnits,
  type X402Service,
} from './policy.js'
import { publicKeyOf } from './sdjwt.js'

/**
 * The rule that refused an action: a policy field, `firstPayment` when nobody
 * approved the first payment to an x402 service, `mandate` when an AP2
 * mandate refused it (`details.constraint` names the mandate's claim or
 * constraint), `ledger` when the spend ledger failed, `receipts` when the
 * x402 client could not write a receipt, or `agentCredential` when the agent's credential refused
 * it. A credential whose status cannot be read refuses with `SPEND_POLICY_DENIED`; one the tGBP
 * API says is revoked, expired or unknown refuses with `AGENT_REVOKED`. Both carry this rule.
 */
export type SpendPolicyRule =
  | 'expiresAt'
  | 'actions'
  | 'chains'
  | 'destinations'
  | 'perTransferCap'
  | 'dailyCap'
  | 'redemptionApprovalAbove'
  | 'services'
  | 'categoryBudgets'
  | 'paymentsPerMinute'
  | 'firstPayment'
  | 'mandate'
  | 'ledger'
  | 'receipts'
  | 'agentCredential'

export type SpendRequest =
  | { action: 'balance'; chain: string }
  | {
      action: Exclude<SpendAction, 'balance' | 'x402'>
      chain: string
      /** Recipient address, mint destination address, or redemption bank id. */
      destination: string
      /** Pounds, as a decimal string. */
      amount: string
      /** A swap that buys USDC for an x402 payment: its swap intent. Required with `usdc`. */
      swapIntentId?: string
      /**
       * A swap that buys USDC for an x402 payment: the USDC it buys, as a decimal string. The caps
       * check the swap at its tGBP cost, and the daily cap counts it until a `swap-converted`
       * record shows its USDC arrived: from then the tGBP is USDC the agent still holds, and the
       * payment that spends it counts.
       */
      usdc?: string
      /** A swap that buys USDC for an x402 payment: its quote's effective rate. */
      rate?: string
    }
  | {
      action: 'x402'
      chain: string
      /** The payee address. */
      destination: string
      /** Pounds, as a decimal string. */
      amount: string
      /** The URL paid for. */
      url: string
      /** Why the agent is paying. Required, because the ledger records it. */
      reason: string
      /**
       * AP2 v0.2 mandates the payment is made under, each a compact SD-JWT or a
       * `~~`-joined chain: a Payment Mandate, a Checkout Mandate, or one of each.
       * Each must allow the payment, and so must the policy.
       */
      mandate?: string | readonly string[]
      /**
       * `USDC` for a payment in USDC. `amount` is then its pound value at `rate`, which the caps
       * check and the daily cap counts, like any x402 payment.
       */
      asset?: 'USDC'
      /** A payment in USDC: the price, as a decimal string. */
      usdc?: string
      /** A payment in USDC: the swap quote's effective rate. */
      rate?: string
      /** The payee screen the x402 client ran, recorded with the payment. */
      screening?: PayeeScreening
      /**
       * The MPP session this payment opens, by its payment channel id. The amount is then the
       * session's whole deposit, the most it can spend, and the ledger records it on the entry.
       */
      session?: string
    }

/** A ledger record: what happened, not a spend, so no rule checks it and no cap counts it. */
export type SpendRecord = Omit<LedgerEntry, 'at' | 'day' | 'record'> & { record: LedgerRecord }

/** What an MPP session spent by the time it closed. See `SpendGuard.recordSessionClose`. */
export interface SessionCloseRecord {
  chain: string
  /** The payee address, as on the entry that opened the session. */
  destination: string
  /** The URL the session paid for. */
  url: string
  /** The session's payment channel id. */
  session: string
  /** What the session spent, in pounds, as a decimal string. At most its deposit. */
  spent: string
}

export type ApprovalRequest =
  | {
      action: 'redeem'
      chain: string
      destination: string
      amount: string
      /** The policy's `redemptionApprovalAbove`. */
      threshold: string
    }
  | {
      /** The first x402 payment to a service. Once one is recorded, the budgets alone decide. */
      action: 'x402'
      chain: string
      destination: string
      amount: string
      url: string
      reason: string
      /** The `x402.services` match the URL falls under. */
      service: string
      category: string
    }

/**
 * Asks a human to approve an action. Resolve `true` only on an explicit yes.
 * The guard aborts `signal` when its wait runs out or the caller cancels, and
 * treats the timeout, any other value, and a rejection as a refusal.
 */
export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>

export interface SpendGuardOptions {
  policy: SpendPolicy
  /** The append-only spend ledger for this policy. */
  ledgerPath: string
  /**
   * Without one, every redemption above the approval threshold, and every
   * first x402 payment to a service, is refused. A first payment under a
   * mandate whose signer named its payee needs no approver: the mandate approves it.
   */
  approver?: Approver
  /** How long to wait for a human before refusing. Default 5 minutes. */
  approvalTimeoutMs?: number
  /** How long to wait for another process holding the ledger lock. Default 5 seconds. */
  ledgerLockWaitMs?: number
  /** Clock, for tests. */
  now?: () => Date
  /**
   * The agent's tGBP credential, the compact JWT the tGBP API issued. With one, every action
   * that moves value first asks the API for its status, and a revoked, expired or unknown
   * credential refuses with `AGENT_REVOKED` before anything is signed. A status that cannot be
   * read refuses too, unless the policy sets `allowUnreachableCredentialStatus`.
   */
  agentCredential?: string
  /** How long a status answer is reused: at most, and by default, 10 seconds. */
  credentialStatusCacheMs?: number
  /** The `fetch` the status check uses, for tests. */
  fetch?: typeof fetch
}

/** Pounds, as decimal strings. */
export interface SpendBudget {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string
  dailyCap: string
  /** What the ledger records as spent today. */
  spent: string
  /**
   * What is left under the daily cap today: `0` once the policy has expired.
   * The other rules can still refuse an action within it.
   */
  remaining: string
}

export interface SpendGuard {
  readonly policy: SpendPolicy
  /**
   * Resolves with the ledger entry once the action is allowed and recorded, or with undefined
   * for a balance read, which records nothing. Throws `SPEND_POLICY_DENIED` otherwise.
   * A cancel through `signal` before the action is recorded throws the signal's reason, stops
   * any wait for approval at once, and records nothing.
   */
  authorize(request: SpendRequest, signal?: AbortSignal): Promise<LedgerEntry | undefined>
  /** Today's spend against the daily cap. Throws `SPEND_POLICY_DENIED` if the ledger cannot be read. */
  budget(): Promise<SpendBudget>
  /**
   * Appends a record to the ledger, dated by the guard's clock, and resolves with it: a swap's tGBP
   * deposit, a swap whose USDC had not arrived in time, one whose USDC arrived, one that ended
   * unconverted, one an operator closed, or a USDC payment that settled. Throws `RangeError` for a record the ledger could not read back, and
   * `SPEND_POLICY_DENIED` if the ledger cannot be written. The x402 client needs it to pay a seller
   * in USDC.
   */
  record?(record: SpendRecord): Promise<LedgerEntry>
  /**
   * Every ledger entry, spends and records, oldest first. Throws `SPEND_POLICY_DENIED` if the
   * ledger cannot be read. The x402 client reads it to find a swap still open.
   */
  entries?(): Promise<LedgerEntry[]>
  /**
   * Records what an MPP session spent once it has closed, and resolves with the close record.
   * The entry that opened the session already counts its whole deposit, and keeps counting
   * it: the record counts nothing, so the ledger may overstate a session's cost, never
   * understate it. It is never refused by the policy, because it records what already
   * happened. Throws `RangeError` when `spent` is malformed, negative or above the session's
   * deposit, or when the ledger holds no entry that opened the session.
   */
  recordSessionClose?(record: SessionCloseRecord): Promise<LedgerEntry>
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000
/** The longest x402 `reason` the ledger accepts, in characters. */
export const MAX_REASON_LENGTH = 500

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

export function createSpendGuard(options: SpendGuardOptions): SpendGuard {
  // Validated here as well as when loaded: a policy built in code skips the file loader, and a
  // malformed expiry or cap must refuse, never pass.
  // Frozen, so the caps the guard decides by, and the rule set its receipts name, never change.
  const policy = deepFreeze(parseSpendPolicy(options.policy))
  const ledger = new SpendLedger(options.ledgerPath, options.ledgerLockWaitMs)
  const now = options.now ?? (() => new Date())
  const approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const expiresAt = Date.parse(policy.expiresAt)
  const dailyCap = toPolicyUnits(policy.dailyCap)
  const approvalAbove = toPolicyUnits(policy.redemptionApprovalAbove)
  const categoryOf = new Map(policy.x402?.services.map(({ match, category }) => [match, category]))
  const mandateKeys = policy.mandates?.keys.map((key) => publicKeyOf(key)) ?? []
  const credentialStatus = statusChecker(options, now)

  function checkExpiry(request: SpendRequest, inputs: DecisionInputs): void {
    const at = now()
    inputs.checked_at = at.toISOString()
    const refusal = expiryRefusal(policy, at)
    if (refusal) throw refused(refusal, request)
  }

  async function readLedger(request: SpendRequest, inputs: DecisionInputs): Promise<LedgerEntry[]> {
    try {
      return await ledger.entries()
    } catch (error) {
      inputs.ledger_error = true
      throw ledgerDenied(ledger.path, request, error)
    }
  }

  /**
   * The cap or budget `amount` would break at time `at`, given what `entries` already spent. It
   * records what it checked against in `inputs`.
   */
  function overLimit(
    request: Exclude<SpendRequest, { action: 'balance' }>,
    amount: bigint,
    service: X402Service | undefined,
    entries: LedgerEntry[],
    at: Date,
    inputs: DecisionInputs,
    mandates: readonly VerifiedMandate[] = [],
  ): TgbpKitError | undefined {
    const state = spendState(entries, at, service)
    const mandateRefusal =
      mandates.length > 0 && request.action === 'x402'
        ? checkMandates(
            mandates,
            { payee: request.destination, amount, at },
            entries.filter((entry) => entry.action === 'x402'),
          )
        : undefined
    inputs.spent_today = formatAmount(state.spentToday, POLICY_DECIMALS)
    if (state.categorySpent !== undefined) {
      inputs.category_spent = formatAmount(state.categorySpent, POLICY_DECIMALS)
    }
    if (state.paymentsLastMinute !== undefined) {
      inputs.payments_last_minute = state.paymentsLastMinute
    }
    const refusal = limitRefusal(
      policy,
      amount,
      request.amount,
      service,
      state,
      mandateRefusal && {
        rule: 'mandate',
        reason: mandateRefusal.reason,
        extra: {
          constraint: mandateRefusal.constraint,
          ...(mandateRefusal.mandate ? { refusedBy: mandateRefusal.mandate } : {}),
        },
      },
    )
    if (refusal === undefined) return undefined
    if (refusal.rule === 'mandate' && mandateRefusal) {
      inputs.mandate_refusal = { stage: 'limits', constraint: mandateRefusal.constraint }
    }
    return refused(refusal, request)
  }

  /** What `entries` spent, as the caps count it at time `at`. */
  function spendState(
    entries: LedgerEntry[],
    at: Date,
    service: X402Service | undefined,
  ): SpendState {
    const spentToday = sumDay(entries, utcDay(at))
    if (service === undefined || policy.x402 === undefined) return { spentToday }
    // Rolling windows. An entry dated in the future still counts, so a skewed clock overstates.
    const x402Since = (ms: number) =>
      entries.filter(
        (entry) =>
          entry.action === 'x402' &&
          entry.record === undefined &&
          Date.parse(entry.at) > at.getTime() - ms,
      )
    const categorySpent = x402Since(DAY_MS)
      // Its recorded category, or its service's category now, so moving a service keeps its spend.
      .filter(
        (entry) =>
          entry.category === service.category ||
          (entry.service !== undefined && categoryOf.get(entry.service) === service.category),
      )
      .reduce((total, entry) => total + toPolicyUnits(entry.amount), 0n)
    return { spentToday, categorySpent, paymentsLastMinute: x402Since(MINUTE_MS).length }
  }

  async function authorize(
    request: SpendRequest,
    signal?: AbortSignal,
  ): Promise<LedgerEntry | undefined> {
    signal?.throwIfAborted()
    const inputs: DecisionInputs = { chain: request.chain, checked_at: '' }
    try {
      const entry = await decideAction(request, signal, inputs)
      return entry && attachInputs(entry, inputs)
    } catch (error) {
      throw attachInputs(error, inputs)
    }
  }

  async function decideAction(
    request: SpendRequest,
    signal: AbortSignal | undefined,
    inputs: DecisionInputs,
  ): Promise<LedgerEntry | undefined> {
    checkExpiry(request, inputs)
    const scope = scopeRefusal(policy, request.action, request.chain)
    if (scope) throw refused(scope, request)
    if (request.action === 'balance') return undefined

    const { destination } = request
    if (
      request.action === 'x402' &&
      (typeof request.reason !== 'string' ||
        request.reason.trim() === '' ||
        request.reason.length > MAX_REASON_LENGTH)
    ) {
      throw new RangeError(`an x402 payment needs a reason of 1 to ${MAX_REASON_LENGTH} characters`)
    }
    if (
      request.action === 'x402' &&
      request.session !== undefined &&
      (typeof request.session !== 'string' || request.session === '')
    ) {
      throw new RangeError('an x402 session must be named by its payment channel id')
    }
    // Verified first, so every refusal after names the mandate the payment came with.
    const mandates = request.action === 'x402' ? verifyMandates(request, inputs) : []
    const authority = authorityOf(mandates)
    try {
      return await decide(request, signal, destination, mandates, authority, inputs)
    } catch (error) {
      throw authority ? withMandate(error, authority) : error
    }
  }

  /** The AP2 mandates a payment came with, verified. Throws `SPEND_POLICY_DENIED` for any that fails. */
  function verifyMandates(
    request: Extract<SpendRequest, { action: 'x402' }>,
    inputs: DecisionInputs,
  ): VerifiedMandate[] {
    if (request.mandate === undefined) return []
    const refuse = (reason: string, constraint: string): TgbpKitError => {
      inputs.mandate_refusal = { stage: 'verify', constraint }
      return denied('mandate', reason, request, { constraint })
    }
    const given: unknown = request.mandate
    const texts = typeof given === 'string' ? [given] : Array.isArray(given) ? [...given] : []
    if (texts.length === 0 || texts.length > MAX_MANDATES) {
      throw refuse(`pass 1 to ${MAX_MANDATES} mandates`, 'mandate')
    }
    if (mandateKeys.length === 0) {
      throw refuse('the spend policy trusts no mandate key ("mandates.keys")', 'mandate')
    }
    return texts.map((text) => {
      try {
        return verifyMandate(text, mandateKeys, now())
      } catch (error) {
        const refusal = mandateRefusal(error)
        if (!refusal) throw error
        throw refuse(refusal.reason, refusal.constraint)
      }
    })
  }

  async function decide(
    request: Exclude<SpendRequest, { action: 'balance' }>,
    signal: AbortSignal | undefined,
    destination: string,
    mandates: readonly VerifiedMandate[],
    authority: MandateRef | undefined,
    inputs: DecisionInputs,
  ): Promise<LedgerEntry> {
    const swapFields = {
      // Read off any request: a USDC asset on an action other than x402 is refused below.
      ...('asset' in request && request.asset !== undefined ? { asset: request.asset } : {}),
      ...('swapIntentId' in request && request.swapIntentId !== undefined
        ? { swapIntentId: request.swapIntentId }
        : {}),
      ...(request.usdc !== undefined ? { usdc: request.usdc } : {}),
      ...(request.rate !== undefined ? { rate: request.rate } : {}),
    }
    // Checked as the ledger reads them, so an entry written here always reads back.
    const malformed = malformedSwapField({ action: request.action, ...swapFields })
    if (malformed !== undefined) throw new RangeError(`malformed ${malformed}`)
    const unlisted = destinationRefusal(policy, destination)
    if (unlisted) throw refused(unlisted, request)
    let service: X402Service | undefined
    if (request.action === 'x402') {
      const matched = serviceOf(policy, request.url)
      if ('refusal' in matched) throw refused(matched.refusal, request)
      service = matched.service
    }
    const amount = toPolicyUnits(request.amount)
    if (amount <= 0n) throw new RangeError('amount must be greater than zero')
    inputs.amount = formatAmount(amount, POLICY_DECIMALS)
    const overCap = perTransferRefusal(policy, amount, request.amount)
    if (overCap) throw refused(overCap, request)
    // Before a human is asked, so nobody approves an action a revoked agent asked for.
    let credential = await checkCredential(request, amount, signal, inputs)

    // Check the caps before asking a human, so nobody approves an action that would fail.
    const entries = await readLedger(request, inputs)
    signal?.throwIfAborted()
    const limited = overLimit(request, amount, service, entries, now(), inputs, mandates)
    if (limited) throw limited

    if (request.action === 'redeem' && amount > approvalAbove) {
      const { approved, approverError } = await waitForApproval(
        {
          action: 'redeem',
          chain: request.chain,
          destination,
          amount: request.amount,
          threshold: policy.redemptionApprovalAbove,
        },
        signal,
      )
      signal?.throwIfAborted()
      if (!approved) {
        throw denied(
          'redemptionApprovalAbove',
          `a redemption over ${policy.redemptionApprovalAbove} needs a human's approval, and none was given`,
          request,
          approverError ? { approverError } : {},
        )
      }
      // The policy may have expired, or the agent been revoked, while the human was deciding.
      checkExpiry(request, inputs)
      credential = await checkCredential(request, amount, signal, inputs)
    }

    // A service the ledger has paid before was approved then; the budgets decide from here.
    let firstPayment: 'owner' | 'mandate' | undefined
    if (request.action === 'x402' && service !== undefined) {
      inputs.paid_service_before = entries.some(
        (entry) =>
          entry.action === 'x402' && entry.record === undefined && entry.service === service.match,
      )
      // The person who signed the mandate, under a key the policy trusts, approved this payee.
      if (!inputs.paid_service_before && mandates.length > 0) {
        const namedBy = payeeNamedBy(mandates, destination)
        inputs.payee_named = namedBy !== undefined
        if (namedBy) {
          inputs.payee_named_by = namedBy
          firstPayment = 'mandate'
        }
      }
    }
    if (
      request.action === 'x402' &&
      service !== undefined &&
      !inputs.paid_service_before &&
      !inputs.payee_named
    ) {
      const { approved, approverError } = await waitForApproval(
        {
          action: 'x402',
          chain: request.chain,
          destination,
          amount: request.amount,
          url: request.url,
          reason: request.reason,
          service: service.match,
          category: service.category,
        },
        signal,
      )
      // A caller that gave up while the owner decided paid nothing, so it records nothing, and
      // the service's first payment still needs the owner's approval.
      signal?.throwIfAborted()
      inputs.approved = approved
      if (!approved) {
        throw denied(
          'firstPayment',
          `approval required: the first payment to "${service.match}" needs the owner's approval${inputs.payee_named === false ? ', since no mandate the person signed names its payee' : ''}, and none was given`,
          request,
          { service: service.match, ...(approverError ? { approverError } : {}) },
        )
      }
      checkExpiry(request, inputs)
      credential = await checkCredential(request, amount, signal, inputs)
      firstPayment = 'owner'
    }

    const at = now()
    const entry: LedgerEntry = {
      at: at.toISOString(),
      day: utcDay(at),
      action: request.action,
      chain: request.chain,
      destination,
      amount: formatAmount(amount, POLICY_DECIMALS),
      ...(request.action === 'x402'
        ? {
            url: request.url,
            pence: formatAmount(amount, POLICY_DECIMALS - 2),
            reason: request.reason,
            ...(service ? { service: service.match, category: service.category } : {}),
            ...(firstPayment === 'owner' ? { firstPayment: true as const } : {}),
            ...(firstPayment === 'mandate' ? { mandateApproved: true as const } : {}),
            ...(authority ? { mandate: authority, mandates: hopsOf(mandates) } : {}),
            ...(request.screening ? { screening: request.screening } : {}),
            ...(request.session === undefined ? {} : { session: request.session }),
          }
        : {}),
      ...swapFields,
      ...(credential ? { credential } : {}),
    }
    signal?.throwIfAborted()
    let result: ReserveResult<TgbpKitError>
    try {
      // Again under the ledger lock: another process may have spent since the check above.
      result = await ledger.reserve(entry, (recorded) => {
        // Stamp the entry with the time it is checked at, after any wait for the lock.
        const checkedAt = now()
        entry.at = checkedAt.toISOString()
        entry.day = utcDay(checkedAt)
        return overLimit(request, amount, service, recorded, checkedAt, inputs, mandates)
      })
    } catch (error) {
      inputs.ledger_error = true
      throw ledgerDenied(ledger.path, request, error)
    }
    if (!result.ok) throw result.refusal
    return entry
  }

  /**
   * The credential's status for the ledger, or undefined without a credential. Throws
   * `AGENT_REVOKED`, after appending an `agent-revoked` record, when the tGBP API says the
   * credential is revoked, expired or unknown, and `SPEND_POLICY_DENIED` when its status cannot be
   * read and the policy does not allow that.
   */
  async function checkCredential(
    request: Exclude<SpendRequest, { action: 'balance' }>,
    amount: bigint,
    signal: AbortSignal | undefined,
    inputs: DecisionInputs,
  ): Promise<LedgerCredential | undefined> {
    if (!credentialStatus) return undefined
    const id = credentialStatus.credential.id
    const status = await credentialStatus.check(signal)
    signal?.throwIfAborted()
    const unreadable = status.state === 'unreachable' && status.unreadable === true
    inputs.credential = { status: status.state, ...(unreadable ? { unreadable: true } : {}) }
    if (status.state === 'active') return { id, status: 'active' }
    if (status.state === 'unreachable') {
      if (credentialAllows(policy, status.state, unreadable)) {
        return { id, status: 'unreachable', error: status.error }
      }
      throw denied(
        'agentCredential',
        `the status of agent credential ${id} could not be checked: ${status.error}`,
        request,
        { credentialId: id, statusError: status.error },
      )
    }
    const revokedAt = status.state === 'revoked' ? status.revokedAt : undefined
    const refusal = new TgbpKitError(
      'AGENT_REVOKED',
      `Agent credential ${id} is ${status.state === 'unknown' ? 'unknown to the tGBP API' : status.state}, so ${request.action} was refused`,
      {
        details: {
          ...requestDetails(request),
          rule: 'agentCredential',
          credentialId: id,
          status: status.state,
          ...(revokedAt ? { revokedAt } : {}),
        },
      },
    )
    const at = now()
    const record: LedgerEntry = {
      at: at.toISOString(),
      day: utcDay(at),
      action: request.action,
      chain: request.chain,
      destination: request.destination,
      amount: formatAmount(amount, POLICY_DECIMALS),
      ...(request.action === 'x402' ? { url: request.url, reason: request.reason } : {}),
      record: 'agent-revoked',
      credential: { id, status: status.state },
    }
    try {
      await ledger.append(record)
    } catch (error) {
      // Refused either way; the details say the ledger did not record it.
      throw new TgbpKitError(refusal.code, refusal.message, {
        details: { ...refusal.details, ledgerError: errorMessage(error) },
      })
    }
    throw refusal
  }

  /** Stops waiting at the timeout or at the caller's cancel, whichever comes first. */
  async function waitForApproval(
    request: ApprovalRequest,
    signal: AbortSignal | undefined,
  ): Promise<{ approved: boolean; approverError?: string }> {
    const { approver } = options
    if (!approver) return { approved: false, approverError: 'no approver is configured' }
    const controller = new AbortController()
    const stop = new Promise<false>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(false), { once: true })
    })
    const cancel = () => controller.abort()
    const timer = setTimeout(cancel, approvalTimeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const answer = await Promise.race([approver(request, controller.signal), stop])
      // Only an explicit true approves; a truthy string or object does not.
      if (controller.signal.aborted) {
        return { approved: false, approverError: 'no answer before the timeout' }
      }
      return { approved: answer === true }
    } catch (error) {
      // Refuse, but say why: a broken client must not look like a human's "no".
      return { approved: false, approverError: errorMessage(error) }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }

  async function budget(): Promise<SpendBudget> {
    const at = now()
    const day = utcDay(at)
    let spent: bigint
    try {
      spent = await ledger.spentOn(day)
    } catch (error) {
      throw new TgbpKitError(
        'SPEND_POLICY_DENIED',
        `The spend ledger ${ledger.path} cannot be read, so today's budget is unknown`,
        {
          cause: error,
          details: { rule: 'ledger', ledgerPath: ledger.path, ledgerError: errorMessage(error) },
        },
      )
    }
    const left = at.getTime() >= expiresAt || spent >= dailyCap ? 0n : dailyCap - spent
    return {
      day,
      dailyCap: formatAmount(dailyCap, POLICY_DECIMALS),
      spent: formatAmount(spent, POLICY_DECIMALS),
      remaining: formatAmount(left, POLICY_DECIMALS),
    }
  }

  async function record(fields: SpendRecord): Promise<LedgerEntry> {
    const at = now()
    // The guard's clock dates every record: a caller's own `at` or `day` never reaches the ledger.
    const entry: LedgerEntry = { ...fields, at: at.toISOString(), day: utcDay(at) }
    if (entry.record === undefined) throw new RangeError('malformed record')
    // A close is checked against the session it closes, so it goes through recordSessionClose.
    if (entry.record === 'session-closed') {
      throw new RangeError('record a session close with recordSessionClose')
    }
    // Checked as the ledger reads it, so a record written here always reads back.
    try {
      parseEntry(JSON.stringify(entry), `the ${entry.record} record`)
    } catch (error) {
      throw new RangeError(errorMessage(error), { cause: error })
    }
    try {
      await ledger.append(entry)
    } catch (error) {
      throw recordDenied(ledger.path, `the ${entry.record} record was not written`, error)
    }
    return entry
  }

  async function entries(): Promise<LedgerEntry[]> {
    try {
      return await ledger.entries()
    } catch (error) {
      throw recordDenied(ledger.path, 'its entries cannot be read', error)
    }
  }

  async function recordSessionClose(close: SessionCloseRecord): Promise<LedgerEntry> {
    const { chain, destination, url, session, spent } = close ?? ({} as SessionCloseRecord)
    if (typeof session !== 'string' || session === '') {
      throw new RangeError('a session close needs the session id')
    }
    // parseAmount refuses a negative or malformed amount with a RangeError.
    const spentUnits = toPolicyUnits(String(spent))
    const at = now()
    const entry: LedgerEntry = {
      at: at.toISOString(),
      day: utcDay(at),
      action: 'x402',
      chain,
      destination,
      // A record counts towards no cap: the open entry already counts the whole deposit.
      amount: '0',
      url,
      session,
      sessionSpent: formatAmount(spentUnits, POLICY_DECIMALS),
      record: 'session-closed',
    }
    let result: ReserveResult<RangeError>
    try {
      result = await ledger.reserve(entry, (recorded) => {
        const opened = recorded.find(
          (one) => one.action === 'x402' && one.record === undefined && one.session === session,
        )
        if (opened === undefined) {
          return new RangeError(`the ledger holds no entry that opened session ${session}`)
        }
        if (opened.chain !== chain || opened.destination !== destination || opened.url !== url) {
          return new RangeError(
            `the close of session ${session} names another chain, payee or URL than its open entry`,
          )
        }
        if (recorded.some((one) => one.record === 'session-closed' && one.session === session)) {
          return new RangeError(`the ledger already records the close of session ${session}`)
        }
        if (spentUnits > toPolicyUnits(opened.amount)) {
          return new RangeError(
            `session ${session} cannot have spent ${entry.sessionSpent}, above its deposit of ${opened.amount}`,
          )
        }
        const checkedAt = now()
        entry.at = checkedAt.toISOString()
        entry.day = utcDay(checkedAt)
        return undefined
      })
    } catch (error) {
      throw recordDenied(ledger.path, `the close of session ${session} was not recorded`, error)
    }
    if (!result.ok) throw result.refusal
    return entry
  }

  return { policy, authorize, budget, record, entries, recordSessionClose }
}

/** The credential's status checker, or undefined without one. Throws `RangeError` for a malformed credential. */
function statusChecker(
  options: SpendGuardOptions,
  now: () => Date,
): CredentialStatusChecker | undefined {
  if (options.agentCredential === undefined) return undefined
  try {
    return new CredentialStatusChecker(decodeAgentCredential(options.agentCredential), {
      cacheMs: options.credentialStatusCacheMs,
      fetch: options.fetch,
      now: () => now().getTime(),
    })
  } catch (error) {
    if (error instanceof MalformedCredential) throw new RangeError(error.message)
    throw error
  }
}

function recordDenied(path: string, consequence: string, cause: unknown): TgbpKitError {
  return new TgbpKitError(
    'SPEND_POLICY_DENIED',
    `The spend ledger ${path} cannot be read or written, so ${consequence}`,
    { cause, details: { rule: 'ledger', ledgerPath: path, ledgerError: errorMessage(cause) } },
  )
}

/** Freezes `value` and everything in it. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item)
    Object.freeze(value)
  }
  return value
}

function refused(refusal: Refusal, request: SpendRequest): TgbpKitError {
  return denied(refusal.rule, refusal.reason, request, refusal.extra)
}

function denied(
  rule: SpendPolicyRule,
  reason: string,
  request: SpendRequest,
  extra: Record<string, unknown> = {},
): TgbpKitError {
  return new TgbpKitError(
    'SPEND_POLICY_DENIED',
    `Spend policy refused ${request.action}: ${reason}`,
    {
      details: { ...requestDetails(request), ...extra, rule },
    },
  )
}

/** The request as error details. A mandate stays out: it is the person's signed instructions. */
function requestDetails(request: SpendRequest): Record<string, unknown> {
  if (!('mandate' in request)) return { ...request }
  const { mandate: _mandate, ...rest } = request
  return rest
}

/** `error` with `details.mandate` set, when it is a spend policy refusal. */
function withMandate(error: unknown, mandate: MandateRef): unknown {
  if (!(error instanceof TgbpKitError)) return error
  if (error.code !== 'SPEND_POLICY_DENIED' && error.code !== 'AGENT_REVOKED') return error
  return new TgbpKitError(error.code, error.message, {
    cause: error.cause,
    details: { ...error.details, mandate },
  })
}

function ledgerDenied(path: string, request: SpendRequest, cause: unknown): TgbpKitError {
  return new TgbpKitError(
    'SPEND_POLICY_DENIED',
    `Spend policy refused ${request.action}: the spend ledger ${path} cannot be read or written, so the daily cap cannot be checked`,
    {
      cause,
      details: {
        ...requestDetails(request),
        rule: 'ledger',
        ledgerPath: path,
        ledgerError: errorMessage(cause),
      },
    },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
