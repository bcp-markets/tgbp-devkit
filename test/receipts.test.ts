/**
 * The receipt ledger: signed, hash-chained records, and verifyLedger catching
 * an edited, deleted or reordered line.
 */
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  type ReceiptFields,
  ReceiptLedger,
  receiptKeyId,
  type SpendPolicy,
  spendPolicyHash,
  verifyLedger,
} from '../src/agent/index.js'

const NOW = new Date('2026-12-07T12:00:00Z')

const FIELDS: ReceiptFields = {
  agent: 'eip155:84532:0x2222222222222222222222222222222222222222',
  authority: { policy_hash: 'policy-hash', rule: 'services', mandate: null },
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

  /** Three receipts, the first two allowed and closed by an outcome each. */
  async function fourLines(): Promise<string[]> {
    const first = await ledger.recordReceipt(FIELDS)
    await ledger.recordOutcome({ receipt: first.id, outcome: 'settled', transaction_id: '0xab' })
    await ledger.recordReceipt({ ...FIELDS, outcome: 'refused' })
    const fourth = await ledger.recordReceipt(FIELDS)
    await ledger.recordOutcome({ receipt: fourth.id, outcome: 'failed', error: 'PAYMENT_REFUSED' })
    return (await readFile(ledger.path, 'utf8')).trimEnd().split('\n')
  }

  it('signs each record and links it to the one before', async () => {
    const receipt = await ledger.recordReceipt(FIELDS)
    const outcome = await ledger.recordOutcome({
      receipt: receipt.id,
      outcome: 'settled',
      transaction_id: '0xab',
    })
    const kid = receiptKeyId(await ledger.publicKey())
    expect(receipt).toEqual({
      v: 1,
      type: 'receipt',
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      iat: NOW.getTime() / 1000,
      ...FIELDS,
      kid,
      prev_hash: null,
      sig: expect.stringMatching(/^[\w-]{86}$/),
    })
    expect(outcome).toEqual({
      v: 1,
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
    const lines = await fourLines()
    const result = await verifyLedger(ledger.path, await ledger.publicKey())
    expect(result).toEqual({ ok: true, records: 5, head: expect.any(String) })
    expect(lines).toHaveLength(5)
  })

  it('fails verification for an edited line', async () => {
    const lines = await fourLines()
    lines[2] = (lines[2] ?? '').replace('"amount":"5"', '"amount":"1"')
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 3,
      problem: 'its signature does not match its contents',
    })
  })

  it('fails verification for a deleted line', async () => {
    const lines = await fourLines()
    lines.splice(2, 1)
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 3,
      problem: expect.stringContaining('prev_hash'),
    })
  })

  it('fails verification for reordered lines', async () => {
    const lines = await fourLines()
    const [third, fourth] = [lines[2] ?? '', lines[3] ?? '']
    lines[2] = fourth
    lines[3] = third
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 3,
      problem: expect.stringContaining('prev_hash'),
    })
  })

  it('fails verification for a deleted first line', async () => {
    const lines = await fourLines()
    await writeFile(ledger.path, `${lines.slice(1).join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 1,
    })
  })

  it('fails verification for a last line written in another form', async () => {
    const lines = await fourLines()
    lines[4] = JSON.stringify(JSON.parse(lines[4] ?? '{}'), null, 1).replaceAll('\n', '')
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 5,
      problem: 'it is not in the form the kit writes',
    })
  })

  it('fails verification for a signature spelt in standard base64', async () => {
    const lines = await fourLines()
    const last = JSON.parse(lines[4] ?? '{}') as { sig: string }
    last.sig = Buffer.from(last.sig, 'base64url').toString('base64')
    lines[4] = JSON.stringify(last)
    await writeFile(ledger.path, `${lines.join('\n')}\n`)
    expect(await verifyLedger(ledger.path, await ledger.publicKey())).toMatchObject({
      ok: false,
      line: 5,
    })
  })

  it('fails verification against another key', async () => {
    await fourLines()
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(await verifyLedger(ledger.path, publicKey)).toMatchObject({
      ok: false,
      line: 1,
      problem: 'it is signed by another key',
    })
  })

  it('verifies a missing ledger as empty', async () => {
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(await verifyLedger(ledger.path, publicKey)).toEqual({ ok: true, records: 0, head: null })
  })

  it('makes the key once, readable by its owner only, and every ledger on it shares it', async () => {
    const other = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath })
    const [a, b] = await Promise.all([ledger.recordReceipt(FIELDS), other.recordReceipt(FIELDS)])
    expect(a.kid).toBe(b.kid)
    expect((await stat(ledger.keyPath)).mode & 0o777).toBe(0o600)
    expect(await verifyLedger(ledger.path, await other.publicKey())).toMatchObject({
      ok: true,
      records: 2,
    })
  })

  it('refuses an outcome for a receipt that is unknown, refused or already closed', async () => {
    const refused = await ledger.recordReceipt({ ...FIELDS, outcome: 'refused' })
    const allowed = await ledger.recordReceipt(FIELDS)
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
    await ledger.recordReceipt(FIELDS)
    await rm(ledger.keyPath)
    const fresh = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath })
    await expect(fresh.recordReceipt(FIELDS)).rejects.toThrow('is missing')
    await expect(fresh.ready()).rejects.toThrow('is missing')
  })

  it('refuses to extend a ledger signed by another key', async () => {
    await ledger.recordReceipt(FIELDS)
    const other = new ReceiptLedger({ path: ledger.path, keyPath: join(dir, 'other-key.pem') })
    const { privateKey } = generateKeyPairSync('ed25519')
    await writeFile(other.keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
    await expect(other.recordReceipt(FIELDS)).rejects.toThrow('signed by another key')
    await expect(other.ready()).rejects.toThrow('signed by another key')
  })

  it('refuses at the preflight while another process holds the ledger lock', async () => {
    const held = new ReceiptLedger({ path: ledger.path, keyPath: ledger.keyPath, lockWaitMs: 50 })
    await writeFile(`${ledger.path}.lock`, '')
    await expect(held.ready()).rejects.toThrow('lock')
  })

  it('records an unconfirmed outcome with its deadline', async () => {
    const receipt = await ledger.recordReceipt(FIELDS)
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
    await ledger.recordReceipt(FIELDS)
    await writeFile(ledger.path, `${await readFile(ledger.path, 'utf8')}{"v":1,"ty`)
    await expect(ledger.recordReceipt(FIELDS)).rejects.toThrow(':2 is not valid JSON')
    await expect(ledger.ready()).rejects.toThrow(':2 is not valid JSON')
  })
})

describe('spendPolicyHash', () => {
  it('hashes the same policy the same whatever its key order', () => {
    const policy: SpendPolicy = {
      version: 1,
      expiresAt: '2099-01-01T00:00:00Z',
      actions: ['x402'],
      chains: ['base-sepolia'],
      destinations: ['0x1111111111111111111111111111111111111111'],
      perTransferCap: '1',
      dailyCap: '2',
      redemptionApprovalAbove: '0',
    }
    const reordered = Object.fromEntries(Object.entries(policy).reverse()) as SpendPolicy
    expect(spendPolicyHash(reordered)).toBe(spendPolicyHash(policy))
    expect(spendPolicyHash({ ...policy, dailyCap: '3' })).not.toBe(spendPolicyHash(policy))
  })
})
