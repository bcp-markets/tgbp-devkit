/**
 * The receipt ledger: an append-only JSON Lines file with a signed receipt for
 * every x402 payment the spend guard decided, and a second record for each
 * allowed payment's outcome.
 *
 * Each line is signed with Ed25519 and carries the SHA-256 of the line before
 * it. Editing, deleting or reordering a line breaks the chain, and
 * `verifyLedger` names the first line that fails. Removing lines from the end
 * leaves a shorter chain that still verifies: compare its `head` with one you
 * kept to catch that.
 *
 * The kit makes the signing key the first time it writes a receipt, and keeps
 * it in `keyPath`. Anyone who can read that file can sign receipts, so keep it
 * as private as the wallet key.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
  verify,
} from 'node:crypto'
import { link, open, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

import {
  appendSynced,
  LOCK_WAIT_MS,
  type PayeeScreening,
  syncDirectory,
  withFileLock,
} from './ledger.js'
import type { MandateRef } from './mandates.js'
import type { SpendPolicy } from './policy.js'

export const RECEIPT_VERSION = 1

/**
 * How a payment ended: `refused` by the spend guard; once allowed, `settled`, `failed`, or
 * `unconfirmed` when it was sent and the kit could not tell whether it settled.
 */
export type ReceiptOutcome = 'settled' | 'refused' | 'failed' | 'unconfirmed'

export interface ReceiptAuthority {
  /** The SHA-256 of the spend policy the guard applied, from `spendPolicyHash`. */
  policy_hash: string
  /**
   * The rule that decided. A refusal names the rule that refused it. An
   * allowed payment names `firstPayment` when its owner approved it as the
   * first payment to a service, and `services` otherwise: a service paid
   * before, inside its budgets.
   */
  rule: string
  /**
   * The AP2 mandate the payment was made under: its id, type, stage and hash.
   * With a Payment Mandate and a Checkout Mandate, the Payment Mandate. Null
   * for a payment made under the spend policy alone, or refused before its
   * mandate verified.
   */
  mandate: MandateRef | null
}

/** What the kit decided about one payment, written before anything is signed. */
export interface ReceiptRecord {
  v: typeof RECEIPT_VERSION
  type: 'receipt'
  id: string
  /** When it was written, in seconds since the epoch. */
  iat: number
  /** The agent that paid: its wallet as a CAIP-10 account id, `eip155:84532:0x…`. */
  agent: string
  authority: ReceiptAuthority
  /** The payee address. */
  payee: { id: string }
  /** The token contract address. */
  asset: string
  /** The CAIP-2 network, `eip155:84532`. */
  network: string
  /** The price in pence, as a decimal string. */
  payment_amount: { amount: string; currency: 'GBP' }
  /** The URL paid for, without credentials, query or fragment. */
  url: string
  /** Why the agent said it was paying. */
  reason: string
  /** The payee screen the x402 client ran before the decision. Absent on receipts written before it screened. */
  screening?: PayeeScreening
  /** `authorized` until an outcome record follows; `refused` is final. */
  outcome: 'authorized' | 'refused'
  /** The signing key's id, from `receiptKeyId`. */
  kid: string
  /** The SHA-256 of the line before, base64url. Null on the first line. */
  prev_hash: string | null
  /** The Ed25519 signature over the record without `sig`, base64url. */
  sig: string
}

/** How an allowed payment ended, linked to its receipt by `receipt`. */
export interface OutcomeRecord {
  v: typeof RECEIPT_VERSION
  type: 'outcome'
  id: string
  /** The receipt this outcome closes. */
  receipt: string
  iat: number
  /**
   * `settled`; `failed` when the kit saw no settlement; `unconfirmed` when the payment was sent
   * and its outcome is unknown. A failed or unconfirmed payment may still settle until `deadline`.
   */
  outcome: 'settled' | 'failed' | 'unconfirmed'
  /** Settled only: the transaction hash, as the server reported it. */
  transaction_id?: string
  /** Failed or unconfirmed: the error code, or `CANCELLED` when the caller gave up before sending. */
  error?: string
  /** Failed or unconfirmed, once signed: when the signed payment stops being valid, in seconds since the epoch. */
  deadline?: number
  /**
   * Failed or unconfirmed, once signed on Solana: the last block height the transaction can land
   * in, as a decimal string.
   */
  last_valid_block_height?: string
  kid: string
  prev_hash: string | null
  sig: string
}

export type ReceiptLedgerRecord = ReceiptRecord | OutcomeRecord

/** A receipt with its outcome record folded in. */
export interface Receipt extends Omit<ReceiptRecord, 'outcome'> {
  /** `authorized` when the payment was allowed and no outcome was recorded. */
  outcome: ReceiptOutcome | 'authorized'
  transaction_id?: string
  error?: string
  /** A failed or unconfirmed payment may still settle until then. */
  deadline?: number
  /** A failed or unconfirmed Solana payment may still land until this block height. */
  last_valid_block_height?: string
  /** The outcome record's signature. */
  outcome_sig?: string
}

type Unsigned<T> = Omit<T, 'v' | 'type' | 'id' | 'iat' | 'kid' | 'prev_hash' | 'sig'>

export type ReceiptFields = Unsigned<ReceiptRecord>
export type OutcomeFields = Unsigned<OutcomeRecord>

export type LedgerVerification =
  | {
      ok: true
      /** How many records it holds. */
      records: number
      /** The hash of its last line, or null when it is empty. Keep it to catch a truncation later. */
      head: string | null
    }
  | {
      ok: false
      /** The 1-based line that failed. */
      line: number
      problem: string
    }

export interface ReceiptLedgerOptions {
  /** The receipt ledger file. */
  path: string
  /** The Ed25519 private key, as PKCS#8 PEM. Made on the first write if missing. */
  keyPath: string
  /** How long to wait for another process holding the ledger lock. Default 5 seconds. */
  lockWaitMs?: number
  /** Clock, for tests. */
  now?: () => Date
}

export class ReceiptLedger {
  readonly path: string
  readonly keyPath: string
  private readonly lockWaitMs: number
  private readonly now: () => Date
  private key: Promise<KeyObject> | undefined

  constructor(options: ReceiptLedgerOptions) {
    this.path = options.path
    this.keyPath = options.keyPath
    this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS
    this.now = options.now ?? (() => new Date())
  }

  /**
   * The public key that verifies this ledger. With no key file, it makes the key pair if the
   * ledger is empty, and throws if the ledger already holds records.
   */
  async publicKey(): Promise<KeyObject> {
    return createPublicKey(await this.privateKey())
  }

  /**
   * Throws if a record could not be written now: the key cannot be loaded or made, the ledger
   * lock is held past the wait, the ledger cannot be opened for appending, or it holds a line
   * that does not parse or was signed by another key. Call it before committing to a payment.
   */
  async ready(): Promise<void> {
    const kid = receiptKeyId(await this.privateKey())
    await withFileLock(this.path, 'receipt ledger', this.lockWaitMs, async () => {
      const handle = await open(this.path, 'a', 0o600)
      await handle.close()
      assertOneKey(parseLines(await readLedger(this.path), this.path), kid, this.keyPath)
    })
  }

  /** Writes a receipt and resolves with the signed record once it is synced to disk. */
  async recordReceipt(fields: ReceiptFields): Promise<ReceiptRecord> {
    return this.append<ReceiptRecord>('receipt', fields, () => undefined)
  }

  /**
   * Writes the outcome of an allowed payment. Throws if `fields.receipt` is
   * not an allowed receipt in this ledger, or already has an outcome.
   */
  async recordOutcome(fields: OutcomeFields): Promise<OutcomeRecord> {
    return this.append<OutcomeRecord>('outcome', fields, (records) => {
      const receipt = records.find((record) => record.id === fields.receipt)
      if (receipt?.type !== 'receipt' || receipt.outcome !== 'authorized') {
        return `${fields.receipt} is not an allowed receipt in ${this.path}`
      }
      if (records.some((record) => record.type === 'outcome' && record.receipt === receipt.id)) {
        return `${fields.receipt} already has an outcome`
      }
      return undefined
    })
  }

  /** Every record, oldest first. Throws if the ledger cannot be read. It does not verify them. */
  async records(): Promise<ReceiptLedgerRecord[]> {
    return parseLines(await readLedger(this.path), this.path).map(({ record }) => record)
  }

  /** Every receipt with its outcome, oldest first. It does not verify them. */
  async receipts(): Promise<Receipt[]> {
    const records = await this.records()
    const outcomes = new Map<string, OutcomeRecord>()
    for (const record of records) {
      if (record.type === 'outcome') outcomes.set(record.receipt, record)
    }
    return records.flatMap((record): Receipt[] => {
      if (record.type !== 'receipt') return []
      const outcome = outcomes.get(record.id)
      if (!outcome) return [record]
      return [
        {
          ...record,
          outcome: outcome.outcome,
          ...(outcome.transaction_id === undefined
            ? {}
            : { transaction_id: outcome.transaction_id }),
          ...(outcome.error === undefined ? {} : { error: outcome.error }),
          ...(outcome.deadline === undefined ? {} : { deadline: outcome.deadline }),
          ...(outcome.last_valid_block_height === undefined
            ? {}
            : { last_valid_block_height: outcome.last_valid_block_height }),
          outcome_sig: outcome.sig,
        },
      ]
    })
  }

  private privateKey(): Promise<KeyObject> {
    if (!this.key) {
      // A key made for a ledger that already has records would leave those records unverifiable.
      this.key = loadOrCreateKey(this.keyPath, async () => (await this.records()).length === 0)
      // A failed load is not cached, so the next write can try again.
      this.key.catch(() => {
        this.key = undefined
      })
    }
    return this.key
  }

  private async append<T extends ReceiptLedgerRecord>(
    type: T['type'],
    fields: Unsigned<T>,
    refuse: (records: ReceiptLedgerRecord[]) => string | undefined,
  ): Promise<T> {
    const key = await this.privateKey()
    const kid = receiptKeyId(key)
    return withFileLock(this.path, 'receipt ledger', this.lockWaitMs, async () => {
      // Parsing every line refuses to extend a ledger whose last line is torn or corrupt.
      const lines = parseLines(await readLedger(this.path), this.path)
      assertOneKey(lines, kid, this.keyPath)
      const refusal = refuse(lines.map(({ record }) => record))
      if (refusal !== undefined) throw new Error(refusal)
      const last = lines.at(-1)
      const body = {
        v: RECEIPT_VERSION,
        type,
        id: randomUUID(),
        iat: Math.floor(this.now().getTime() / 1000),
        ...fields,
        kid,
        prev_hash: last ? lineHash(last.text) : null,
      }
      const record = { ...body, sig: signBody(body, key) } as unknown as T
      await appendSynced(this.path, `${JSON.stringify(record)}\n`)
      return record
    })
  }
}

/**
 * Checks every line of the receipt ledger at `path` against `publicKey`: its
 * signature, its link to the line before, and that each outcome closes one
 * earlier allowed receipt. A missing file verifies as empty.
 */
export async function verifyLedger(
  path: string,
  publicKey: KeyObject | string,
): Promise<LedgerVerification> {
  const key = typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey
  const kid = receiptKeyId(key)
  const text = await readLedger(path)
  const seen = new Map<string, ReceiptLedgerRecord>()
  const closed = new Set<string>()
  let prev: string | null = null
  let count = 0
  for (const [index, lineText] of text.split('\n').entries()) {
    if (lineText.trim() === '') continue
    const line = index + 1
    const fail = (problem: string): LedgerVerification => ({ ok: false, line, problem })
    let record: ReceiptLedgerRecord
    try {
      record = parseRecord(lineText)
    } catch (error) {
      return fail((error as Error).message)
    }
    // Exactly the bytes the kit wrote, so no edit to the last line goes unnoticed either.
    if (lineText !== JSON.stringify(record)) return fail('it is not in the form the kit writes')
    if (Buffer.from(record.sig, 'base64url').toString('base64url') !== record.sig) {
      return fail('its signature is not canonical base64url')
    }
    if (record.kid !== kid) return fail('it is signed by another key')
    if (record.prev_hash !== prev) {
      return fail(
        'its prev_hash does not match the line before: a line was edited, deleted or moved',
      )
    }
    const { sig, ...body } = record
    if (!verifySignature(body, sig, key)) return fail('its signature does not match its contents')
    if (seen.has(record.id)) return fail(`its id ${record.id} appears twice`)
    if (record.type === 'outcome') {
      const receipt = seen.get(record.receipt)
      if (receipt?.type !== 'receipt' || receipt.outcome !== 'authorized') {
        return fail(`its receipt ${record.receipt} is not an earlier allowed receipt`)
      }
      if (closed.has(record.receipt)) return fail(`receipt ${record.receipt} has two outcomes`)
      closed.add(record.receipt)
    }
    seen.set(record.id, record)
    prev = lineHash(lineText)
    count += 1
  }
  return { ok: true, records: count, head: prev }
}

/**
 * The SHA-256 of a spend policy, base64url: the hash of its JSON with every
 * object's keys sorted, so the same policy always hashes the same.
 */
export function spendPolicyHash(policy: SpendPolicy): string {
  return base64url(createHash('sha256').update(canonicalJson(policy)).digest())
}

/** The id a receipt names its key by: the SHA-256 of the public key's DER, base64url. */
export function receiptKeyId(key: KeyObject): string {
  const publicKey = key.type === 'private' ? createPublicKey(key) : key
  return base64url(
    createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest(),
  )
}

async function loadOrCreateKey(
  keyPath: string,
  canCreate: () => Promise<boolean>,
): Promise<KeyObject> {
  try {
    return await readKey(keyPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!(await canCreate())) {
    throw new Error(
      `The receipt key ${keyPath} is missing, and the receipt ledger already holds records it signed. Restore the key, or move the ledger aside to start a new one.`,
    )
  }
  const { privateKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  // Written in full and synced under a temporary name, then linked into place, so another process
  // never reads half a key, and the first of two processes to link wins.
  const temporary = `${keyPath}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.write(pem)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await link(temporary, keyPath)
    await syncDirectory(dirname(keyPath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    // The temporary file holds the key too; it never outlives this call.
    await unlink(temporary).catch(() => {})
  }
  return readKey(keyPath)
}

/** A ledger signed under two keys could never verify, so a key that did not sign it refuses. */
function assertOneKey(
  lines: { record: ReceiptLedgerRecord }[],
  kid: string,
  keyPath: string,
): void {
  if (lines.some(({ record }) => record.kid !== kid)) {
    throw new Error(
      `The receipt ledger was signed by another key than ${keyPath}. Restore the key that signed it, or move the ledger aside to start a new one.`,
    )
  }
}

async function readKey(keyPath: string): Promise<KeyObject> {
  const key = createPrivateKey(await readFile(keyPath, 'utf8'))
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${keyPath} is not an Ed25519 private key`)
  }
  return key
}

async function readLedger(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    // No file yet means no receipts yet; any other failure is fatal.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function parseLines(text: string, path: string): { text: string; record: ReceiptLedgerRecord }[] {
  return text.split('\n').flatMap((line, index) => {
    if (line.trim() === '') return []
    try {
      return [{ text: line, record: parseRecord(line) }]
    } catch (error) {
      throw new Error(`${path}:${index + 1} ${(error as Error).message}`, { cause: error })
    }
  })
}

function parseRecord(line: string): ReceiptLedgerRecord {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new Error('is not valid JSON')
  }
  const record = (value ?? {}) as Partial<ReceiptLedgerRecord>
  if (
    record.v !== RECEIPT_VERSION ||
    (record.type !== 'receipt' && record.type !== 'outcome') ||
    typeof record.id !== 'string' ||
    typeof record.kid !== 'string' ||
    typeof record.sig !== 'string' ||
    (record.prev_hash !== null && typeof record.prev_hash !== 'string') ||
    (record.type === 'receipt' && !['authorized', 'refused'].includes(String(record.outcome))) ||
    (record.type === 'outcome' &&
      (typeof (record as OutcomeRecord).receipt !== 'string' ||
        !['settled', 'failed', 'unconfirmed'].includes(String(record.outcome))))
  ) {
    throw new Error('is not a receipt record')
  }
  return record as ReceiptLedgerRecord
}

function signBody(body: object, key: KeyObject): string {
  return base64url(sign(null, Buffer.from(JSON.stringify(body)), key))
}

function verifySignature(body: object, signature: string, key: KeyObject): boolean {
  return verify(null, Buffer.from(JSON.stringify(body)), key, Buffer.from(signature, 'base64url'))
}

function lineHash(line: string): string {
  return base64url(createHash('sha256').update(line).digest())
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url')
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}
