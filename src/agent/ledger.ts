/**
 * The spend ledger: an append-only JSON Lines file of every value-moving
 * action a spend policy allowed, so the daily cap survives a restart.
 *
 * An action is recorded before it is signed or sent, and stays recorded if it
 * then fails: the ledger may overstate what was spent, never understate it.
 */
import { open, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import { parseAmount } from '../amount.js'
import { assertSwapIntentId } from '../api/swap.js'
import type { MandateRef } from './mandates.js'
import { POLICY_DECIMALS, SPEND_ACTIONS, type SpendAction, toPolicyUnits } from './policy.js'

export interface LedgerEntry {
  /** ISO time the action was recorded. */
  at: string
  /** The UTC day it counts against, `YYYY-MM-DD`. */
  day: string
  action: SpendAction
  chain: string
  destination: string
  /** Pounds, as a decimal string. */
  amount: string
  /** x402 payments only: the URL paid for. */
  url?: string
  /** x402 payments only: the price in pence, as a decimal string. */
  pence?: string
  /** x402 payments: why the agent paid. A `swap-closed` record: why the operator closed the swap. */
  reason?: string
  /** x402 payments only: the policy's `x402.services` match the URL paid. */
  service?: string
  /** x402 payments only: the budget the payment spent from. */
  category?: string
  /** x402 payments only: set on the first payment to a service, which its owner approved. */
  firstPayment?: true
  /**
   * x402 payments under AP2 mandates only: set on the first payment to a service when a mandate
   * the person signed names its payee, so the mandate approved it and nobody was asked.
   */
  mandateApproved?: true
  /** x402 payments under AP2 mandates only: the mandate the payment was made under. */
  mandate?: MandateRef
  /** x402 payments under AP2 mandates only: every hop of every mandate it came with. */
  mandates?: MandateRef[]
  /**
   * x402 payments in USDC only. `amount` is the price's pound value at `rate`, and the daily cap
   * counts it on the day it is paid, like any x402 payment.
   */
  asset?: 'USDC'
  /**
   * USDC payments and the swaps that buy their USDC: the USDC amount, as a decimal string. A swap
   * that carries it and its `swapIntentId` is checked against the caps, and counts in the day's
   * spend until a `swap-converted` record shows its USDC arrived: from then its tGBP is USDC the
   * agent still holds, and the payment that spends the USDC counts.
   */
  usdc?: string
  /** USDC payments and their swaps: the swap quote's effective rate, as a decimal string. */
  rate?: string
  /** Swaps that buy USDC for an x402 payment, and their records: the swap intent. */
  swapIntentId?: string
  /**
   * Records only: the tGBP deposit of a swap, or the seller's settlement of a USDC payment. A
   * `swap-deposited` record's `destination` is the swap's deposit address.
   */
  transaction?: string
  /** Records only: the swap intent's status when recorded. */
  status?: string
  /**
   * A swap's `swap-deposited` record, or the `swap-not-ready` record of a deposit that may have
   * been sent: the payer's USDC balance just before the deposit, as a decimal string. The swap's
   * USDC has arrived once the balance, plus the USDC payments settled since, reaches it plus the
   * USDC the swap buys.
   */
  usdcBefore?: string
  /**
   * Set on an entry that records what happened rather than a spend: a swap's tGBP deposit sent, a
   * swap whose USDC had not arrived by the seller's deadline, a swap whose USDC arrived, a swap
   * that ended without converting, a swap an operator closed, a USDC payment that settled, or an MPP session that closed. A
   * record counts towards no cap, budget or rate, and no rule checks it.
   */
  record?: LedgerRecord
  /** x402 payments only: what the payee screen found before the payment was signed. */
  screening?: PayeeScreening
  /**
   * A guard with an agent credential: the credential and what its status check found. `active`
   * on an allowed action; `unreachable` on one the policy's `allowUnreachableCredentialStatus`
   * let through, with the reason; `revoked`, `expired` or `unknown` on an `agent-revoked` record.
   */
  credential?: LedgerCredential
  /**
   * MPP sessions only: the session's payment channel id. The entry that opens a session
   * carries the whole deposit as its `amount`; its `session-closed` record carries
   * `sessionSpent` and an `amount` of `0`.
   */
  session?: string
  /**
   * MPP sessions only, on the `session-closed` record: what the session spent, in pounds. It is a note,
   * never a refund: the open entry keeps counting the whole deposit against every cap.
   */
  sessionSpent?: string
}

export const LEDGER_CREDENTIAL_STATUSES = [
  'active',
  'unreachable',
  'revoked',
  'expired',
  'unknown',
] as const
export interface LedgerCredential {
  /** The credential id. */
  id: string
  status: (typeof LEDGER_CREDENTIAL_STATUSES)[number]
  /** `unreachable` only: why the status could not be read. */
  error?: string
}

export const LEDGER_RECORDS = [
  'swap-deposited',
  'swap-not-ready',
  'swap-converted',
  'swap-ended',
  'swap-closed',
  'settled',
  'agent-revoked',
  'session-closed',
] as const
export type LedgerRecord = (typeof LEDGER_RECORDS)[number]

/**
 * The tGBP API's screen of an x402 payee, as the spend ledger and the receipt
 * ledger record it. A testnet payee is `skipped`. `unavailable` means the screen
 * could not run; `allowed` says whether the policy's `x402.allowUnscreenedPayee`
 * let the payment go ahead. An `unreadable` screen is an answer the kit could
 * not read, or one for another address or chain: it is never allowed.
 */
export type PayeeScreening =
  | {
      verdict: 'low' | 'medium' | 'high' | 'ofac'
      /** The API's chain name for the payee's chain. */
      chain: string
      riskScore: number | null
      directHit: boolean
      sanctionsDesignations: string[]
      screenedAt: string
      fromCache: boolean
      /**
       * Set on a `high` or `ofac` answer the kit could not read in full; the
       * verdict still refuses, and the other fields keep only what was readable.
       */
      error?: string
    }
  | { verdict: 'unavailable'; chain?: string; error: string; allowed: boolean; unreadable?: true }
  | { verdict: 'skipped'; reason: 'testnet' }

export type ReserveResult<R> = { ok: true } | { ok: false; refusal: R }

export const LOCK_WAIT_MS = 5_000
const LOCK_RETRY_MS = 25

export class SpendLedger {
  /**
   * `lockWaitMs` is how long to wait for another process to release the
   * ledger lock before refusing.
   */
  constructor(
    readonly path: string,
    private readonly lockWaitMs = LOCK_WAIT_MS,
  ) {}

  /** What the ledger records as spent on `day`, at `POLICY_DECIMALS`. Throws if it cannot be read. */
  async spentOn(day: string): Promise<bigint> {
    return sumDay(await this.entries(), day)
  }

  /**
   * Record `entry` unless `refuse` returns a refusal for the entries already
   * recorded. The read, the check and the append run under a lock file, so
   * two processes sharing a ledger cannot both spend the last of a cap. The
   * append is synced to disk before this resolves, so a crash after it cannot
   * lose the record.
   */
  async reserve<R>(
    entry: LedgerEntry,
    refuse: (entries: LedgerEntry[]) => R | undefined,
  ): Promise<ReserveResult<R>> {
    return withFileLock(this.path, 'ledger', this.lockWaitMs, async () => {
      const refusal = refuse(await this.entries())
      if (refusal !== undefined) return { ok: false, refusal }
      await appendSynced(this.path, `${JSON.stringify(entry)}\n`)
      return { ok: true }
    })
  }

  /**
   * Record `entry` with no check, under the same lock as `reserve`, synced to disk before this
   * resolves. For records only: a spend goes through `reserve`.
   */
  async append(entry: LedgerEntry): Promise<void> {
    await withFileLock(this.path, 'ledger', this.lockWaitMs, () =>
      appendSynced(this.path, `${JSON.stringify(entry)}\n`),
    )
  }

  /** Every entry, oldest first. Throws if the ledger cannot be read. */
  async entries(): Promise<LedgerEntry[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      // No file yet means nothing spent yet; any other failure is fatal.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    return text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line, index) => parseEntry(line, `${this.path}:${index + 1}`))
  }
}

/**
 * Runs `fn` holding `<path>.lock`. Only the holder ever removes the lock. A
 * lock left by a process that died is never broken automatically, because a
 * slow holder looks the same; `what` refuses until someone who knows the
 * process is gone deletes it.
 */
export async function withFileLock<T>(
  path: string,
  what: string,
  lockWaitMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = `${path}.lock`
  const deadline = Date.now() + lockWaitMs
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      await handle.close()
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (Date.now() > deadline) {
        throw new Error(
          `The ${what} lock ${lockPath} is held. If no tgbp process is running, delete it.`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await fn()
  } finally {
    // Never let the release hide fn's own result or error. A lock that
    // could not be removed makes the next action refuse, which surfaces it.
    await unlink(lockPath).catch(() => {})
  }
}

/** Appends `line` and syncs it to disk, so a crash after this resolves cannot lose it. */
export async function appendSynced(path: string, line: string): Promise<void> {
  const handle = await open(path, 'a', 0o600)
  let created: boolean
  try {
    created = (await handle.stat()).size === 0
    await handle.write(line)
    await handle.sync()
  } finally {
    await handle.close()
  }
  // A new file is durable only once its directory entry is, too.
  if (created) await syncDirectory(dirname(path))
}

/** Syncs a directory, so a file just created in it survives a crash. */
export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** The UTC day `date` falls on, `YYYY-MM-DD`. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/**
 * What `entries` spent on `day`, at `POLICY_DECIMALS`. Records spend nothing. A swap that bought
 * USDC for an x402 payment spends nothing once a `swap-converted` record shows its USDC arrived:
 * its tGBP is then USDC the agent still holds, and each USDC payment counts at its pound value on
 * the day it is paid. Until then, and for good when it ends unconverted or an operator closes it,
 * the swap counts, so the sum may overstate but never understates.
 */
export function sumDay(entries: LedgerEntry[], day: string): bigint {
  const converted = new Set(
    entries
      .filter((entry) => entry.record === 'swap-converted' && entry.swapIntentId !== undefined)
      .map((entry) => entry.swapIntentId),
  )
  return entries
    .filter(
      (entry) =>
        entry.day === day &&
        entry.record === undefined &&
        !(
          entry.action === 'swap' &&
          entry.usdc !== undefined &&
          entry.swapIntentId !== undefined &&
          converted.has(entry.swapIntentId)
        ),
    )
    .reduce((total, entry) => total + toPolicyUnits(entry.amount), 0n)
}

export function isMandateRef(value: unknown): value is MandateRef {
  const ref = value as Partial<MandateRef> | null
  return (
    typeof ref === 'object' &&
    ref !== null &&
    typeof ref.id === 'string' &&
    typeof ref.hash === 'string' &&
    (ref.type === 'checkout' || ref.type === 'payment') &&
    (ref.stage === 'open' || ref.stage === 'closed')
  )
}

/**
 * The first malformed field among an entry's swap and USDC fields, or undefined when each is
 * absent or well formed. The guard checks an entry with it before writing, and the ledger
 * when reading, so a written entry always reads back.
 */
export function malformedSwapField(entry: Partial<LedgerEntry>): string | undefined {
  const { action, asset, usdc, rate, swapIntentId, transaction, status, record, usdcBefore } = entry
  const { credential } = entry
  if (credential !== undefined && !isLedgerCredential(credential)) return 'credential'
  // A refusal by credential names the credential and why.
  if (
    record === 'agent-revoked' &&
    (credential === undefined || !['revoked', 'expired', 'unknown'].includes(credential.status))
  ) {
    return 'credential'
  }
  // Only an x402 payment is paid in USDC.
  if (asset !== undefined && (asset !== 'USDC' || action !== 'x402')) return 'asset'
  if (usdc !== undefined && !isDecimal(usdc, USDC_DECIMALS)) return 'usdc'
  if (usdcBefore !== undefined && !isDecimal(usdcBefore, USDC_DECIMALS)) return 'usdcBefore'
  if (rate !== undefined && !isDecimal(rate, POLICY_DECIMALS)) return 'rate'
  if (swapIntentId !== undefined && !isSwapIntentId(swapIntentId)) return 'swapIntentId'
  if (
    transaction !== undefined &&
    (typeof transaction !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(transaction))
  ) {
    return 'transaction'
  }
  if (status !== undefined && typeof status !== 'string') return 'status'
  if (record !== undefined && !(LEDGER_RECORDS as readonly unknown[]).includes(record)) {
    return 'record'
  }
  // A swap that buys USDC is closed by its swap intent, so a leg without one could never close.
  if (action === 'swap' && usdc !== undefined && swapIntentId === undefined) return 'swapIntentId'
  // A session spend belongs on its close record only, and a close record names its session.
  if ((entry.sessionSpent !== undefined) !== (record === 'session-closed')) return 'sessionSpent'
  if (record === 'session-closed' && (typeof entry.session !== 'string' || entry.session === '')) {
    return 'session'
  }
  if (record === 'swap-closed') {
    if (swapIntentId === undefined) return 'swapIntentId'
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') return 'reason'
  }
  return undefined
}

function isLedgerCredential(value: unknown): value is LedgerCredential {
  if (typeof value !== 'object' || value === null) return false
  const { id, status, error } = value as Record<string, unknown>
  return (
    typeof id === 'string' &&
    id !== '' &&
    (LEDGER_CREDENTIAL_STATUSES as readonly unknown[]).includes(status) &&
    (error === undefined || typeof error === 'string')
  )
}

/** USDC has 6 decimals on every chain the kit pays it on. */
const USDC_DECIMALS = 6

function isDecimal(value: unknown, decimals: number): boolean {
  if (typeof value !== 'string') return false
  try {
    parseAmount(value, decimals)
    return true
  } catch {
    return false
  }
}

function isSwapIntentId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    assertSwapIntentId(value)
    return true
  } catch {
    return false
  }
}

/**
 * The entry on one ledger line, checked field by field. `where` names the line in an error. The
 * guard checks each line with it before writing, so a written line always reads back.
 */
export function parseEntry(line: string, where: string): LedgerEntry {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch (error) {
    throw new Error(`${where} is not valid JSON`, { cause: error })
  }
  const { at, day, amount, action, service, category, mandate, mandates, session, sessionSpent } =
    (entry ?? {}) as Partial<LedgerEntry>
  if (
    // An unknown action, service or category would drop out of the x402 windows.
    !(SPEND_ACTIONS as readonly unknown[]).includes(action) ||
    (service !== undefined && typeof service !== 'string') ||
    (category !== undefined && typeof category !== 'string') ||
    // A malformed mandate record would drop out of a mandate's single use and budget.
    (mandate !== undefined && !isMandateRef(mandate)) ||
    (mandates !== undefined && !(Array.isArray(mandates) && mandates.every(isMandateRef))) ||
    (session !== undefined && typeof session !== 'string') ||
    (sessionSpent !== undefined && typeof sessionSpent !== 'string') ||
    typeof at !== 'string' ||
    // A time that does not parse would drop out of every rolling window.
    Number.isNaN(Date.parse(at)) ||
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    typeof amount !== 'string'
  ) {
    throw new Error(`${where} is not a ledger entry`)
  }
  try {
    toPolicyUnits(amount)
  } catch (error) {
    // A corrupt amount must never count as zero.
    throw new Error(`${where} has a malformed amount`, { cause: error })
  }
  // A malformed record marker or asset would move the entry in or out of the sums.
  const malformed = malformedSwapField(entry as Partial<LedgerEntry>)
  if (malformed !== undefined) {
    throw new Error(`${where} has a malformed ${malformed}`)
  }
  if (sessionSpent !== undefined) {
    try {
      toPolicyUnits(sessionSpent)
    } catch (error) {
      // Nor a corrupt session spend: the close record would hide what the session cost.
      throw new Error(`${where} has a malformed session spend`, { cause: error })
    }
  }
  return entry as LedgerEntry
}
