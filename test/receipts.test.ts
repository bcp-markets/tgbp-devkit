/**
 * The receipt ledger: signed, hash-chained records, and verifyLedger catching
 * an edited, deleted or reordered line.
 */
import { execFile } from 'node:child_process'
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { inputsOf } from '../src/agent/decision.js'
import {
  createSpendGuard,
  isTgbpKitError,
  type ReceiptFields,
  ReceiptLedger,
  receiptKeyId,
  type SpendPolicy,
  spendPolicyHash,
  verifyLedger,
} from '../src/agent/index.js'

const NOW = new Date('2026-12-07T12:00:00Z')

const POLICY: SpendPolicy = {
  version: 1,
  expiresAt: '2099-01-01T00:00:00Z',
  actions: ['x402'],
  chains: ['base-sepolia'],
  destinations: ['0x1111111111111111111111111111111111111111'],
  perTransferCap: '0.10',
  dailyCap: '0.12',
  redemptionApprovalAbove: '0',
  x402: {
    services: [{ match: 'api.example.com', category: 'quotes' }],
    categoryBudgets: { quotes: '1.00' },
    paymentsPerMinute: 10,
  },
}

/** A receipt as a guard of your own would leave it: no inputs, so nothing to re-run. */
const FIELDS: ReceiptFields = {
  agent: 'eip155:84532:0x2222222222222222222222222222222222222222',
  authority: { policy_hash: spendPolicyHash(POLICY), rule: 'services', mandate: null },
  payee: { id: '0x1111111111111111111111111111111111111111' },
  asset: '0x3333333333333333333333333333333333333333',
  network: 'eip155:84532',
  payment_amount: { amount: '5', currency: 'GBP' },
  url: 'https://api.example.com/quote',
  reason: 'a quote for the user',
  outcome: 'authorized',
}

describe('ReceiptLedger', () => {
  let dir: string
  let ledger: ReceiptLedger

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tgbp-receipts-'))
    ledger = new ReceiptLedger({
      path: join(dir, 'receipts.jsonl'),
      keyPath: join(dir, 'receipt-key.pem'),
      now: () => NOW,
    })
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  /** The rule set, then three receipts, the first and last allowed and closed by an outcome each. */
  async function sixLines(): Promise<string[]> {
    const first = await ledger.recordReceipt(FIELDS, POLICY)
    await ledger.recordOutcome({ receipt: first.id, outcome: 'settled', transaction_id: '0xab' })
    await ledger.recordReceipt({ ...FIELDS, outcome: 'refused' }, POLICY)
    const fifth = await ledger.recordReceipt(FIELDS, POLICY)
    await ledger.recordOutcome({ receipt: fifth.id, outcome: 'failed', error: 'PAYMENT_REFUSED' })
    return (await readFile(ledger.path, 'utf8')).trimEnd().split('\n')
  }

  it('signs each record and links it to the one before', async () => {
    const receipt = await ledger.recordReceipt(FIELDS, POLICY)
    const outcome = await ledger.recordOutcome({
      receipt: receipt.id,
      outcome: 'settled',
      transaction_id: '0xab',
    })
    const kid = receiptKeyId(await ledger.publicKey())
    const [rules] = await ledger.records()
    expect(rules).toEqual({
      v: 2,
      type: 'rules',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      iat: NOW.getTime() / 1000,
      policy_hash: spendPolicyHash(POLICY),
      policy: POLICY,
      kid,
      prev_hash: null,
      sig: expect.stringMatching(/^[\w-]{86}$/),
    })
    expect(receipt).toEqual({
      v: 2,
      type: 'receipt',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      iat: NOW.getTime() / 1000,
      ...FIELDS,
      kid,
      prev_hash: expect.stringMatching(/^[\w-]{43}$/),
      sig: expect.stringMatching(/^[\w-]{86}$/),
    })
    expect(outcome).toEqual({
      v: 2,
      type: 'outcome',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      iat: NOW.getTime() / 1000,
      receipt: receipt.id,
      outcome: 'settled',
      transaction_id: '0xab',
      kid,
      prev_hash: expect.stringMatching(/^[\w-]{43}$/),
      sig: expect.stringMatching(/^[\w-]{86}$/),
    })
    expect(await ledger.receipts()).toEqual([
      { ...receipt, outcome: 'settled', transaction_id: '0xab', outcome_sig: outcome.sig },
    ])
  })

  it('verifies an untouched ledger, and gives its head', async () => {
    const lines = await sixLines()
    const result = await verifyLedger(ledger.path, await ledger.publicKey())
    // Its receipts record no inputs, as under a guard of your own, so none is re-run.
    expect(result).toEqual({
      ok: true,
      records: 6,
      head: expect.any(String),
      rerun: 0,
      notRerun: 3,
    })
    expect(lines).toHaveLength(6)
  })

  it('fails verification for an edited line', async () => {
    const lines = await sixLines()
    lines[3] = (lines[3] ?? '').replace('"amount":"5"', '"amount":"1"')
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 4,
      problem: 'its signature does not match its contents',
    })
  })

  it('fails verification for a deleted line', async () => {
    const lines = await sixLines()
    lines.splice(3, 1)
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 4,
      problem: expect.stringContaining('prev_hash'),
    })
  })

  it('fails verification for reordered lines', async () => {
    const lines = await sixLines()
    const [fourth, fifth] = [lines[3] ?? '', lines[4] ?? '']
    lines[3] = fifth
    lines[4] = fourth
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 4,
      problem: expect.stringContaining('prev_hash'),
    })
  })

  it('fails verification for a deleted first line', async () => {
    const lines = await sixLines()
    await writeFile(ledger.path, `${lines.slice(1).join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 1,
    })
  })

  it('fails verification for a last line written in another form', async () => {
    const lines = await sixLines()
    lines[5] = JSON.stringify(JSON.parse(lines[5] ?? '{}'), null, 1).replaceAll('\n', '')
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 6,
      problem: 'it is not in the form the kit writes',
    })
  })

  it('fails verification for a signature spelt in standard base64', async () => {
    const lines = await sixLines()
    const last = JSON.parse(lines[5] ?? '{}') as { sig: string }
    last.sig = Buffer.from(last.sig, 'base64url').toString('base64')
    lines[5] = JSON.stringify(last)
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 6,
    })
  })

  it('fails verification against another key', async () => {
    await sixLines()
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(await verifyLedger(ledger.path, publicKey)).toMatchObject({
      ok: false,
      line: 1,
      problem: 'it is signed by another key',
    })
  })

  it('verifies a missing ledger as empty', async () => {
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(await verifyLedger(ledger.path, publicKey)).toEqual({
      ok: true,
      records: 0,
      head: null,
      rerun: 0,
      notRerun: 0,
    })
  })

  it('makes the key once, readable by its owner only, and every ledger on it shares it', async () => {
    const other = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath })
    const [a, b] = await Promise.all([
      ledger.recordReceipt(FIELDS, POLICY),
      other.recordReceipt(FIELDS, POLICY),
    ])
    expect(a.kid).toBe(b.kid)
    expect((await stat(ledger.keyPath)).mode & 0o777).toBe(0o600)
    // One rule set, stored by whichever wrote first, and two receipts.
    expect(await verifyLedger(ledger.path, await other.publicKey())).toMatchObject({
      ok: true,
      records: 3,
    })
  })

  it('refuses an outcome for a receipt that is unknown, refused or already closed', async () => {
    const refused = await ledger.recordReceipt({ ...FIELDS, outcome: 'refused' }, POLICY)
    const allowed = await ledger.recordReceipt(FIELDS, POLICY)
    await ledger.recordOutcome({ receipt: allowed.id, outcome: 'settled', transaction_id: '0xab' })
    for (const receipt of ['nope', refused.id]) {
      await expect(ledger.recordOutcome({ receipt, outcome: 'failed' })).rejects.toThrow(
        'is not an allowed receipt',
      )
    }
    await expect(ledger.recordOutcome({ receipt: allowed.id, outcome: 'failed' })).rejects.toThrow(
      'already has an outcome',
    )
  })

  it('refuses to make a new key for a ledger that already holds records', async () => {
    await ledger.recordReceipt(FIELDS, POLICY)
    await rm(ledger.keyPath)
    const fresh = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath })
    await expect(fresh.recordReceipt(FIELDS, POLICY)).rejects.toThrow('is missing')
    await expect(fresh.ready()).rejects.toThrow('is missing')
  })

  it('refuses to extend a ledger signed by another key', async () => {
    await ledger.recordReceipt(FIELDS, POLICY)
    const other = new ReceiptLedger({ path: ledger.path, keyPath: join(dir, 'other-key.pem') })
    const { privateKey } = generateKeyPairSync('ed25519')
    await writeFile(other.keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
    await expect(other.recordReceipt(FIELDS, POLICY)).rejects.toThrow('signed by another key')
    await expect(other.ready()).rejects.toThrow('signed by another key')
  })

  it('refuses at the preflight while another process holds the ledger lock', async () => {
    const held = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath, lockWaitMs: 50 })
    await writeFile(`${ledger.path}.lock`, '')
    await expect(held.ready()).rejects.toThrow('lock')
  })

  it('records an unconfirmed outcome with its deadline', async () => {
    const receipt = await ledger.recordReceipt(FIELDS, POLICY)
    await ledger.recordOutcome({
      receipt: receipt.id,
      outcome: 'unconfirmed',
      error: 'PAYMENT_UNCONFIRMED',
      deadline: 1_800_000_000,
    })
    expect(await ledger.receipts()).toMatchObject([
      { outcome: 'unconfirmed', error: 'PAYMENT_UNCONFIRMED', deadline: 1_800_000_000 },
    ])
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({ ok: true })
  })

  it('refuses to extend a ledger with a corrupt line', async () => {
    await ledger.recordReceipt(FIELDS, POLICY)
    await writeFile(ledger.path, `${await readFile(ledger.path, 'utf8')}{"v":1,"ty`)
    await expect(ledger.recordReceipt(FIELDS, POLICY)).rejects.toThrow(':3 is not valid JSON')
    await expect(ledger.ready()).rejects.toThrow(':3 is not valid JSON')
  })
})

describe('verifyLedger re-running decisions', () => {
  const PAYEE = '0x1111111111111111111111111111111111111111'
  const URL = 'https://api.example.com/quote'
  let dir: string
  let ledger: ReceiptLedger

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tgbp-rerun-'))
    ledger = new ReceiptLedger({
      path: join(dir, 'receipts.jsonl'),
      keyPath: join(dir, 'receipt-key.pem'),
      now: () => NOW,
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    return rm(dir, { recursive: true, force: true })
  })

  /**
   * Asks the kit's guard about a 5p payment, which its owner approves as the first to the
   * service, then a 10p one, which the 12p daily cap refuses, and receipts both decisions as the
   * x402 client does. Lines: the rule set, the allowed receipt, the refused one.
   */
  async function decideTwo(policy: SpendPolicy = POLICY): Promise<string[]> {
    const guard = createSpendGuard({
      policy,
      ledgerPath: join(dir, 'spend.jsonl'),
      approver: async () => true,
      now: () => NOW,
    })
    const hash = spendPolicyHash(guard.policy)
    const pay = (amount: string) =>
      guard.authorize({
        action: 'x402',
        chain: 'base-sepolia',
        destination: PAYEE,
        amount,
        url: URL,
        reason: 'a quote',
      })
    const fields = (pence: string): Omit<ReceiptFields, 'authority' | 'outcome'> => ({
      agent: 'eip155:84532:0x2222222222222222222222222222222222222222',
      payee: { id: PAYEE },
      asset: '0x3333333333333333333333333333333333333333',
      network: 'eip155:84532',
      payment_amount: { amount: pence, currency: 'GBP' },
      url: URL,
      reason: 'a quote',
      screening: { verdict: 'skipped', reason: 'testnet' },
    })

    const entry = await pay('0.05')
    await ledger.recordReceipt(
      {
        ...fields('5'),
        authority: { policy_hash: hash, rule: 'firstPayment', mandate: null },
        inputs: inputsOf(entry),
        outcome: 'authorized',
      },
      guard.policy,
    )
    const refusal = await pay('0.10').then(
      () => undefined,
      (error: unknown) => error,
    )
    if (!isTgbpKitError(refusal, 'SPEND_POLICY_DENIED')) throw new Error('expected a refusal')
    expect(refusal.details.rule).toBe('dailyCap')
    await ledger.recordReceipt(
      {
        ...fields('10'),
        authority: { policy_hash: hash, rule: 'dailyCap', mandate: null },
        inputs: inputsOf(refusal),
        outcome: 'refused',
      },
      guard.policy,
    )
    return (await readFile(ledger.path, 'utf8')).trimEnd().split('\n')
  }

  /**
   * Writes `records` as the ledger, each re-signed with the ledger's own key and chained to the
   * line before: what someone holding the key could do, which the chain alone cannot catch.
   */
  async function resign(records: Record<string, unknown>[]): Promise<void> {
    const key = createPrivateKey(await readFile(ledger.keyPath, 'utf8'))
    let prev: string | null = null
    const lines = records.map((record) => {
      const { sig: _sig, ...fields } = record
      const body = {
        ...fields,
        prev_hash: prev && createHash('sha256').update(prev).digest('base64url'),
      }
      const text = JSON.stringify({
        ...body,
        sig: sign(null, Buffer.from(JSON.stringify(body)), key).toString('base64url'),
      })
      prev = text
      return text
    })
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
  }

  /** A ledger line as JSON, to edit. */
  interface Line {
    [field: string]: unknown
    policy: SpendPolicy
    policy_hash: string
    outcome: string
    authority: { policy_hash: string; rule: string }
    inputs: Record<string, unknown>
  }

  const parse = (lines: string[]) => lines.map((line) => JSON.parse(line) as Line)

  it('re-runs an allowed and a refused decision, and both match', async () => {
    const lines = await decideTwo()
    const [rules, allowed, refused] = parse(lines)
    expect(rules).toMatchObject({ type: 'rules', policy_hash: spendPolicyHash(POLICY) })
    expect(allowed?.inputs).toEqual({
      chain: 'base-sepolia',
      checked_at: NOW.toISOString(),
      amount: '0.05',
      spent_today: '0',
      category_spent: '0',
      payments_last_minute: 0,
      paid_service_before: false,
      approved: true,
    })
    expect(refused?.inputs).toMatchObject({ amount: '0.1', spent_today: '0.05' })
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toEqual({
      ok: true,
      records: 3,
      head: expect.any(String),
      rerun: 2,
      notRerun: 0,
    })
  })

  it('needs no network to re-run a ledger', async () => {
    await decideTwo()
    const publicKey = await ledger.publicKey()
    const fetch = vi.fn(async () => {
      throw new Error('verification must not use the network')
    })
    vi.stubGlobal('fetch', fetch)
    expect(await verifyLedger(ledger.path, publicKey)).toMatchObject({ ok: true, rerun: 2 })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('stores each rule set once, and a new one when the policy changes', async () => {
    await decideTwo()
    const other = { ...POLICY, dailyCap: '1.00' }
    await ledger.recordReceipt(
      { ...FIELDS, authority: { ...FIELDS.authority, policy_hash: spendPolicyHash(other) } },
      other,
    )
    const records = await ledger.records()
    expect(records.filter((record) => record.type === 'rules')).toMatchObject([
      { policy_hash: spendPolicyHash(POLICY) },
      { policy_hash: spendPolicyHash(other), policy: other },
    ])
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: true,
      rerun: 2,
      notRerun: 1,
    })
  })

  it('refuses a receipt that names another rule set than the policy given', async () => {
    await expect(ledger.recordReceipt(FIELDS, { ...POLICY, dailyCap: '1.00' })).rejects.toThrow(
      'is not the policy given',
    )
  })

  it('fails a stored rule set edited without changing its version', async () => {
    const records = parse(await decideTwo())
    const rules = records[0] as Line
    rules.policy = { ...rules.policy, dailyCap: '0.20' }
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toEqual({
      ok: false,
      line: 1,
      problem: `its rule set does not hash to its version ${spendPolicyHash(POLICY)}`,
    })
  })

  it('fails the first receipt a stored rule set, edited with its version, would decide otherwise', async () => {
    const records = parse(await decideTwo())
    // Under a 4p daily cap, the 5p payment the guard allowed would have been refused.
    const edited = { ...POLICY, dailyCap: '0.04' }
    const hash = spendPolicyHash(edited)
    const [rules, allowed, refused] = records as [Line, Line, Line]
    Object.assign(rules, { policy: edited, policy_hash: hash })
    for (const receipt of [allowed, refused]) receipt.authority.policy_hash = hash
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toEqual({
      ok: false,
      line: 2,
      problem: `it records authorized by rule firstPayment, and a re-run under rule set ${hash} gives refused by rule dailyCap`,
    })
  })

  it('fails a receipt whose recorded decision was flipped', async () => {
    const records = parse(await decideTwo())
    const refused = records[2] as Line
    refused.outcome = 'authorized'
    refused.authority.rule = 'services'
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toEqual({
      ok: false,
      line: 3,
      problem: `it records authorized by rule services, and a re-run under rule set ${spendPolicyHash(POLICY)} gives refused by rule dailyCap`,
    })
  })

  it('fails a receipt whose rule set is not stored before it', async () => {
    const records = parse(await decideTwo())
    await resign(records.slice(1))
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 1,
      problem: `its rule set ${spendPolicyHash(POLICY)} is not stored on an earlier line`,
    })
  })

  it('fails a receipt whose inputs are incomplete or unreadable', async () => {
    const records = parse(await decideTwo())
    const allowed = records[1] as Line
    delete allowed.inputs.spent_today
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 2,
      problem: 'its inputs lack spent_today, so its decision cannot be re-run',
    })
    allowed.inputs.spent_today = 5
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 2,
      problem: expect.stringContaining('its decision cannot be re-run'),
    })
  })

  it('the tgbp-receipts CLI verifies a ledger, and names the line of a flipped decision', async () => {
    const records = parse(await decideTwo())
    const keyPath = join(dir, 'public.pem')
    await writeFile(
      keyPath,
      (await ledger.publicKey()).export({ type: 'spki', format: 'pem' }) as string,
    )
    const cli = (path: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          ['--import', 'tsx', 'src/agent/receipts-cli.ts', 'verify', path, keyPath],
          (error, stdout, stderr) =>
            resolve({ code: error ? (error.code as number) : 0, stdout, stderr }),
        )
      })
    expect(await cli(ledger.path)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining('3 records, 2 decisions re-run and matched, 0 not re-run'),
    })
    const refused = records[2] as Line
    refused.outcome = 'authorized'
    refused.authority.rule = 'services'
    await resign(records)
    expect(await cli(ledger.path)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`${ledger.path}:3 fails: it records authorized`),
    })
    // A mistyped path must not verify as an empty ledger.
    expect(await cli(join(dir, 'typo.jsonl'))).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Cannot read the receipt ledger'),
    })
  })

  it('fails a receipt whose recorded amount is not its signed price', async () => {
    const records = parse(await decideTwo())
    // The 10p refusal re-recorded as 1p would pass the daily cap; its signed price says 10p.
    ;(records[2] as Line).inputs.amount = '0.01'
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toEqual({
      ok: false,
      line: 3,
      problem: 'its inputs.amount is not its payment_amount, or is not above zero',
    })
  })

  it('fails a payee refusal the re-run screen lets through, and a coerced input', async () => {
    const records = parse(await decideTwo())
    const screened = {
      verdict: 'high',
      chain: 'base',
      riskScore: 80,
      directHit: false,
      sanctionsDesignations: [],
      screenedAt: NOW.toISOString(),
      fromCache: false,
    }
    await ledger.recordReceipt(
      {
        ...FIELDS,
        screening: screened as ReceiptFields['screening'],
        authority: { ...FIELDS.authority, rule: 'payeeRiskThreshold' },
        outcome: 'refused',
      },
      POLICY,
    )
    // Refused before the guard, so the screen alone re-runs it.
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: true,
      rerun: 3,
    })
    const withPayee = parse((await readFile(ledger.path, 'utf8')).trimEnd().split('\n'))
    ;(withPayee[3] as Line).screening = { ...screened, verdict: 'low', riskScore: 5 }
    await resign(withPayee)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 4,
      problem: expect.stringContaining('screens the payee as allowed'),
    })
    // A string "false" must not read as an approval.
    ;(records[1] as Line).inputs.approved = 'false'
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 2,
      problem: 'its decision cannot be re-run: its inputs.approved is malformed',
    })
  })

  it('stores a policy in the form it reads back, so a policy spelling out defaults verifies', async () => {
    const spelled = { ...POLICY, allowUnreachableCredentialStatus: false }
    await ledger.recordReceipt(FIELDS, spelled)
    const [rules] = await ledger.records()
    expect(rules).toMatchObject({ policy_hash: spendPolicyHash(POLICY), policy: POLICY })
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({ ok: true })
  })

  it('fails a version 1 receipt written after a rule set', async () => {
    const records = parse(await decideTwo())
    records.push({ ...(records[2] as Line), id: 'b5c5a8f2-0000-4000-8000-000000000000', v: 1 })
    await resign(records)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 4,
      problem: 'it is a version 1 receipt after a rule set',
    })
  })

  it('freezes the policy a guard decides by, so its rule set cannot change under its receipts', () => {
    const guard = createSpendGuard({ policy: POLICY, ledgerPath: join(dir, 'spend.jsonl') })
    expect(() => {
      ;(guard.policy as { dailyCap: string }).dailyCap = '100'
    }).toThrow(TypeError)
    expect(() =>
      guard.policy.destinations.push('0x9999999999999999999999999999999999999999'),
    ).toThrow(TypeError)
    // The policy passed in stays the caller's to change.
    expect(Object.isFrozen(POLICY)).toBe(false)
  })

  it('verifies a version 1 ledger, which it cannot re-run, and extends it', async () => {
    await ledger.recordReceipt(FIELDS, POLICY)
    const [, receipt] = parse((await readFile(ledger.path, 'utf8')).trimEnd().split('\n'))
    await resign([{ ...receipt, v: 1 }])
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: true,
      records: 1,
      rerun: 0,
      notRerun: 1,
    })
    await decideTwo()
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: true,
      records: 4,
      rerun: 2,
      notRerun: 1,
    })
  })
})

describe('spendPolicyHash', () => {
  it('hashes the same policy the same whatever its key order', () => {
    const policy = POLICY
    const reordered = Object.fromEntries(Object.entries(policy).reverse()) as SpendPolicy
    expect(spendPolicyHash(reordered)).toBe(spendPolicyHash(policy))
    expect(spendPolicyHash({ ...policy, dailyCap: '3' })).not.toBe(spendPolicyHash(policy))
  })
})
