/**
 * MPP streaming sessions in tGBP on Solana: the seller example's `session`
 * challenge and voucher checks, the kit's session client, and the spend
 * ledger's session records. Transactions and vouchers are built and signed
 * for real; only the Solana RPC is faked, so nothing reaches the network.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  type Blockhash,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit'
import { serializeSessionCredential } from '@solana/mpp/client'
import express from 'express'
import { Challenge, Credential, Receipt } from 'mppx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ACTION_NOT_ACCEPTED,
  CHANNEL_UNKNOWN,
  OPEN_TRANSACTION_REFUSED,
  openTransactionProblem,
  VOUCHER_NOT_RISING,
  VOUCHER_REPLAYED,
} from '../examples/x402-seller/mpp-session.js'
import { sellerApp } from '../examples/x402-seller/seller.js'
import {
  createSpendGuard,
  isTgbpKitError,
  type LedgerEntry,
  type SpendGuard,
  type SpendPolicy,
} from '../src/agent/index.js'
import {
  openTgbpSolanaSession,
  PAYMENT_CHANNELS_PROGRAM,
  TGBP_SOLANA_DEVNET,
} from '../src/mpp/solana-session.js'
import { fakeFacilitator, serve } from './x402-fakes.js'

const token = TGBP_SOLANA_DEVNET
const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
/** 1p at 9 decimals: the seller's unit price. */
const ONE_PENNY = 10_000_000n
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N'
const SLOT = 4242
const OPEN_SIGNATURE = '2'.repeat(88)
const CLOSE_SIGNATURE = '3'.repeat(88)

let seller: KeyPairSigner
let payer: KeyPairSigner
/** Every transaction the seller sent, as base64 wire bytes. */
let sent: string[]
let rpcNode: Awaited<ReturnType<typeof serve>>
let server: Awaited<ReturnType<typeof serve>>
let dir: string
let ledgerPath: string

/** The seller's RPC: it confirms whatever it is sent, and serves a fixed blockhash. */
const sellerRpc = () => ({
  sendTransaction: (wire: string) => ({
    send: async () => {
      sent.push(wire)
      return sent.length === 1 ? OPEN_SIGNATURE : CLOSE_SIGNATURE
    },
  }),
  getSignatureStatuses: (signatures: string[]) => ({
    send: async () => ({
      value: signatures.map(() => ({ confirmationStatus: 'confirmed', err: null })),
    }),
  }),
  getLatestBlockhash: () => ({
    send: async () => ({
      context: { slot: BigInt(SLOT) },
      value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n },
    }),
  }),
})

/** Pays MPP sessions to the seller at the local test server, up to £3 a day. */
const policy = (overrides: Partial<SpendPolicy> = {}): SpendPolicy => ({
  version: 1,
  expiresAt: '2099-01-01T00:00:00Z',
  actions: ['x402'],
  chains: ['solana-devnet'],
  destinations: [seller.address],
  perTransferCap: '5',
  dailyCap: '3',
  redemptionApprovalAbove: '0',
  x402: {
    services: [{ match: server.url, category: 'streams' }],
    categoryBudgets: { streams: '10' },
    paymentsPerMinute: 10,
  },
  ...overrides,
})

const guardFor = (overrides: Partial<SpendPolicy> = {}) =>
  createSpendGuard({ policy: policy(overrides), ledgerPath, approver: async () => true })

async function ledger(): Promise<LedgerEntry[]> {
  const text = await readFile(ledgerPath, 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))
}

/** A fetch that records each request's Authorization header. */
function recordingFetch() {
  const authorizations: (string | null)[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    authorizations.push(new Headers(init?.headers).get('authorization'))
    return fetch(input, init)
  }
  return { fetchFn, authorizations }
}

/** The running total a voucher credential carries. */
function voucherTotal(authorization: string | null): bigint {
  if (authorization === null) throw new Error('no credential')
  const { payload } = Credential.deserialize(authorization) as {
    payload: { action: string; voucher?: { data: { cumulativeAmount: string } } }
  }
  if (payload.action !== 'voucher' || !payload.voucher) throw new Error(`a ${payload.action}`)
  return BigInt(payload.voucher.data.cumulativeAmount)
}

type ChallengeRequest = Record<string, unknown>

/** A fetch that rewrites each 402's session challenge, as a hostile seller would send it. */
function tamperingFetch(change: (request: ChallengeRequest) => ChallengeRequest): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init)
    if (response.status !== 402) return response
    const headers = new Headers(response.headers)
    headers.delete('www-authenticate')
    for (const challenge of Challenge.fromResponseList(response)) {
      const request = change(challenge.request as ChallengeRequest)
      headers.append('WWW-Authenticate', Challenge.serialize({ ...challenge, request } as never))
    }
    return new Response(await response.text(), { status: 402, headers })
  }
}

/** A fetch whose close answer carries a receipt that names `reference`, or none. */
function closeReceiptFetch(reference: (channelId: string) => string | undefined): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init)
    const authorization = new Headers(init?.headers).get('authorization')
    if (authorization === null) return response
    const { payload } = Credential.deserialize(authorization) as {
      payload: { action: string; channelId?: string }
    }
    if (payload.action !== 'close' || payload.channelId === undefined) return response
    const headers = new Headers(response.headers)
    const header = headers.get('payment-receipt')
    const named = reference(payload.channelId)
    headers.delete('payment-receipt')
    if (header !== null && named !== undefined) {
      headers.set(
        'payment-receipt',
        Receipt.serialize({ ...Receipt.deserialize(header), reference: named }),
      )
    }
    return new Response(await response.text(), { status: response.status, headers })
  }
}

/** Sends a session credential with `payload` against a fresh challenge from the seller. */
async function sendCredential(payload: Record<string, unknown>): Promise<Response> {
  const [challenge] = Challenge.fromResponseList(await fetch(`${server.url}/stream`))
  const authorization = serializeSessionCredential({ challenge, payload } as never)
  return fetch(`${server.url}/stream`, { headers: { Authorization: authorization } })
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a refusal')
    },
    (error: unknown) => error,
  )
}

beforeEach(async () => {
  sent = []
  seller = await generateKeyPairSigner()
  payer = await generateKeyPairSigner()
  // The JSON-RPC endpoint the seller reads a challenge's recent blockhash and slot from.
  const node = express()
  node.post('/', express.json(), (req, res) => {
    res.json({
      jsonrpc: '2.0',
      id: req.body.id,
      result: {
        context: { slot: SLOT },
        value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 },
      },
    })
  })
  rpcNode = await serve(node)
  server = await serve(
    sellerApp({
      payTo: seller.address,
      token,
      facilitator: fakeFacilitator(NETWORK, { feePayer: seller.address }).facilitator,
      session: { seller, rpc: sellerRpc() as never, rpcUrl: rpcNode.url, capPence: 500 },
    }),
  )
  dir = await mkdtemp(join(tmpdir(), 'tgbp-mpp-session-'))
  ledgerPath = join(dir, 'policy.ledger.jsonl')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await server.close()
  await rpcNode.close()
  await rm(dir, { recursive: true, force: true })
})

describe('the seller example on Solana with sessions', () => {
  it('offers an MPP session priced per unit in tGBP on Solana devnet, and still prices the quote over x402', async () => {
    const response = await fetch(`${server.url}/stream`)
    expect(response.status).toBe(402)
    const [challenge, ...others] = Challenge.fromResponseList(response)
    expect(others).toEqual([])
    expect(challenge).toMatchObject({ method: 'solana', intent: 'session' })
    expect(challenge?.request).toMatchObject({
      currency: token.address,
      decimals: 9,
      network: 'devnet',
      minVoucherDelta: ONE_PENNY.toString(),
      cap: (500n * ONE_PENNY).toString(),
      recipient: seller.address,
      operator: seller.address,
      modes: ['pull'],
      pullVoucherStrategy: 'clientVoucher',
      recentBlockhash: BLOCKHASH,
      recentSlot: String(SLOT),
    })

    const quote = await fetch(`${server.url}/quote`)
    expect(quote.status).toBe(402)
    const required = JSON.parse(
      Buffer.from(quote.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8'),
    )
    expect(required.accepts).toMatchObject([
      { network: NETWORK, asset: token.address, amount: (5n * ONE_PENNY).toString() },
    ])
    expect((await fetch(`${server.url}/health`)).status).toBe(200)
  })

  it('refuses sessions on a chain other than Solana', () => {
    expect(() =>
      sellerApp({
        payTo: '0x1111111111111111111111111111111111111111',
        session: { seller, rpc: sellerRpc() as never },
      }),
    ).toThrow('Solana only')
  })
})

describe('openTgbpSolanaSession', () => {
  it('authorizes the whole deposit once, records it with the session, and opens the channel', async () => {
    const guard = guardFor()
    const authorize = vi.spyOn(guard, 'authorize')
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard,
      depositPence: 50,
      reason: 'a metered data stream',
    })
    expect(session).toMatchObject({
      deposit: 50n * ONE_PENNY,
      unitPrice: ONE_PENNY,
      payee: seller.address,
      spent: 0n,
      openSignature: OPEN_SIGNATURE,
    })
    await session.next()
    await session.next()
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(await ledger()).toMatchObject([
      {
        action: 'x402',
        chain: 'solana-devnet',
        destination: seller.address,
        amount: '0.5',
        pence: '50',
        url: `${server.url}/stream`,
        reason: 'a metered data stream',
        session: session.channelId,
        // A devnet payee is never screened, and the entry says so.
        screening: { verdict: 'skipped' },
      },
    ])
    // The open is the seller's first and only transaction so far.
    expect(sent).toHaveLength(1)
  })

  it('refuses a deposit over the daily cap before anything is signed or sent', async () => {
    const recording = recordingFetch()
    const error = await refusal(
      openTgbpSolanaSession({
        url: `${server.url}/stream`,
        signer: payer,
        guard: guardFor(),
        depositPence: 400,
        reason: 'a metered data stream',
        fetch: recording.fetchFn,
      }),
    )
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED')).toBe(true)
    expect((error as { details: { rule: string } }).details.rule).toBe('dailyCap')
    // Only the unpaid request that read the terms went out.
    expect(recording.authorizations).toEqual([null])
    expect(sent).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('refuses a deposit above the challenge cap', async () => {
    const error = await refusal(
      openTgbpSolanaSession({
        url: `${server.url}/stream`,
        signer: payer,
        guard: guardFor({ dailyCap: '10', perTransferCap: '10' }),
        depositPence: 501,
        reason: 'a metered data stream',
      }),
    )
    expect(isTgbpKitError(error, 'PAYMENT_OVER_LIMIT')).toBe(true)
    expect(await ledger()).toEqual([])
  })

  it('refuses a resource that offers no tGBP session', async () => {
    const error = await refusal(
      openTgbpSolanaSession({
        url: `${server.url}/quote`,
        signer: payer,
        guard: guardFor(),
        depositPence: 50,
        reason: 'a metered data stream',
      }),
    )
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED')).toBe(true)
    expect(await ledger()).toEqual([])
  })

  it('signs one voucher per unit with a total that rises by the unit price, and stops at the deposit', async () => {
    const recording = recordingFetch()
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor(),
      depositPence: 3,
      reason: 'a metered data stream',
      fetch: recording.fetchFn,
    })
    const units: unknown[] = []
    for (let i = 0; i < 3; i++)
      units.push(((await (await session.next()).json()) as { unit: unknown }).unit)
    expect(units).toEqual([1, 2, 3])
    const totals = recording.authorizations.slice(2).map(voucherTotal)
    expect(totals).toEqual([ONE_PENNY, 2n * ONE_PENNY, 3n * ONE_PENNY])
    expect(session.spent).toBe(3n * ONE_PENNY)

    const requests = recording.authorizations.length
    const error = await refusal(session.next())
    expect(isTgbpKitError(error, 'PAYMENT_OVER_LIMIT')).toBe(true)
    expect(recording.authorizations).toHaveLength(requests)
    expect(session.spent).toBe(3n * ONE_PENNY)
  })

  it('runs concurrent calls one at a time, so no two vouchers share a total', async () => {
    const recording = recordingFetch()
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor(),
      depositPence: 10,
      reason: 'a metered data stream',
      fetch: recording.fetchFn,
    })
    const responses = await Promise.all([session.next(), session.next(), session.next()])
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200])
    const totals = recording.authorizations.slice(2).map(voucherTotal)
    expect(totals).toEqual([ONE_PENNY, 2n * ONE_PENNY, 3n * ONE_PENNY])
  })

  it.each<[string, (r: ChallengeRequest) => ChallengeRequest, string]>([
    [
      'another program',
      (r: ChallengeRequest) => ({ ...r, programId: '11111111111111111111111111111111' }),
      'runs on program',
    ],
    [
      'splits',
      (r: ChallengeRequest) => ({ ...r, splits: [{ bps: 5000, recipient: payer.address }] }),
      'splits the payment',
    ],
    [
      'the payer as operator',
      (r: ChallengeRequest) => ({ ...r, operator: payer.address }),
      'cannot pay for the open',
    ],
  ])('refuses a challenge with %s before anything is signed or sent', async (_, change, why) => {
    const error = await refusal(
      openTgbpSolanaSession({
        url: `${server.url}/stream`,
        signer: payer,
        guard: guardFor(),
        depositPence: 50,
        reason: 'a metered data stream',
        fetch: tamperingFetch(change),
      }),
    )
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED')).toBe(true)
    expect((error as Error).message).toMatch(why)
    expect(sent).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('pays no voucher once the spend policy has expired', async () => {
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor({ expiresAt: '2099-01-01T00:00:00Z' }),
      depositPence: 10,
      reason: 'a metered data stream',
    })
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-01-01T00:00:00Z'))
    const error = await refusal(session.next())
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED')).toBe(true)
    expect(session.spent).toBe(0n)
  })

  it.each([
    ['no receipt', () => undefined],
    ['a receipt that names the channel, not a transaction', (channelId: string) => channelId],
  ])('keeps a close with %s open and unconfirmed, and records nothing', async (_, reference) => {
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor(),
      depositPence: 10,
      reason: 'a metered data stream',
      fetch: closeReceiptFetch(reference),
    })
    await session.next()
    const error = await refusal(session.close())
    expect(isTgbpKitError(error, 'PAYMENT_UNCONFIRMED')).toBe(true)
    expect(await ledger()).toHaveLength(1)
  })

  it('closes in one more transaction, returns the unused deposit, and records the final spend', async () => {
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor(),
      depositPence: 50,
      reason: 'a metered data stream',
    })
    for (let i = 0; i < 3; i++) await session.next()
    const closed = await session.close()
    expect(closed).toEqual({
      signature: CLOSE_SIGNATURE,
      spent: 3n * ONE_PENNY,
      refunded: 47n * ONE_PENNY,
    })
    // Two on-chain transactions in all: the open and the close.
    expect(sent).toHaveLength(2)
    const [open, close] = await ledger()
    expect(open).toMatchObject({ amount: '0.5', session: session.channelId })
    expect(close).toMatchObject({
      action: 'x402',
      amount: '0',
      session: session.channelId,
      sessionSpent: '0.03',
      url: `${server.url}/stream`,
      destination: seller.address,
      record: 'session-closed',
    })
    await expect(session.next()).rejects.toThrow('is closed')
  })
})

describe('the seller checks each voucher', () => {
  it('refuses a replayed or a lower voucher with 402 and a fresh challenge, and serves a rising one', async () => {
    const recording = recordingFetch()
    const session = await openTgbpSolanaSession({
      url: `${server.url}/stream`,
      signer: payer,
      guard: guardFor(),
      depositPence: 10,
      reason: 'a metered data stream',
      fetch: recording.fetchFn,
    })
    await session.next()
    await session.next()
    const [first, second] = recording.authorizations.slice(2) as string[]

    const replayed = await fetch(`${server.url}/stream`, {
      headers: { Authorization: `${second}` },
    })
    expect(replayed.status).toBe(402)
    expect(await replayed.json()).toEqual({ error: VOUCHER_REPLAYED })
    expect(Challenge.fromResponseList(replayed)[0]).toMatchObject({ intent: 'session' })

    const lower = await fetch(`${server.url}/stream`, { headers: { Authorization: `${first}` } })
    expect(lower.status).toBe(402)
    expect(await lower.json()).toEqual({ error: VOUCHER_NOT_RISING })

    // Neither refusal ran the route: the next unit served is the third.
    expect(await (await session.next()).json()).toMatchObject({ unit: 3 })
  })

  it('takes no topUp, no open without its transaction, and no voucher for a channel it never opened', async () => {
    const answers = [
      await sendCredential({
        action: 'topUp',
        channelId: payer.address,
        newDeposit: '100',
        signature: OPEN_SIGNATURE,
      }),
      await sendCredential({
        action: 'open',
        channelId: payer.address,
        approvedAmount: '100',
        authorizedSigner: payer.address,
      }),
      await sendCredential({
        action: 'voucher',
        voucher: {
          data: { channelId: payer.address, cumulativeAmount: ONE_PENNY.toString() },
          signature: OPEN_SIGNATURE,
        },
      }),
    ]
    expect(answers.map((answer) => answer.status)).toEqual([402, 402, 402])
    expect(await Promise.all(answers.map((answer) => answer.json()))).toEqual([
      { error: ACTION_NOT_ACCEPTED },
      { error: OPEN_TRANSACTION_REFUSED },
      { error: CHANNEL_UNKNOWN },
    ])
    expect(sent).toEqual([])
  })

  it('signs an open transaction only when it does nothing but open a channel the buyer funds', async () => {
    const wire = (...instructions: Instruction[]) =>
      getBase64EncodedWireTransaction(
        compileTransaction(
          pipe(
            createTransactionMessage({ version: 0 }),
            (m) => setTransactionMessageFeePayer(seller.address, m),
            (m) =>
              setTransactionMessageLifetimeUsingBlockhash(
                { blockhash: BLOCKHASH as Blockhash, lastValidBlockHeight: 0n },
                m,
              ),
            (m) => appendTransactionMessageInstructions(instructions, m),
          ),
        ),
      )
    const open = (funder: string): Instruction => ({
      programAddress: address(PAYMENT_CHANNELS_PROGRAM),
      accounts: [{ address: address(funder), role: AccountRole.WRITABLE_SIGNER }],
      data: new Uint8Array([0]),
    })
    const drain: Instruction = {
      programAddress: address('11111111111111111111111111111111'),
      accounts: [{ address: seller.address, role: AccountRole.WRITABLE_SIGNER }],
      data: new Uint8Array([2]),
    }
    expect(openTransactionProblem(wire(open(payer.address)), seller.address)).toBeUndefined()
    expect(openTransactionProblem(wire(open(payer.address), drain), seller.address)).toBe(
      'its transaction is not one instruction',
    )
    expect(openTransactionProblem(wire(drain), seller.address)).toMatch('runs program 1111')
    expect(openTransactionProblem(wire(open(seller.address)), seller.address)).toBe(
      'the seller would fund its deposit',
    )
    expect(openTransactionProblem('not base64 at all', seller.address)).toMatch('does not decode')
    expect(openTransactionProblem(undefined, seller.address)).toBe('it carries no transaction')
  })
})

describe('session records in the spend ledger', () => {
  const NOW = new Date('2026-10-21T12:00:00Z')
  const open = (session: string, amount = '1') => ({
    action: 'x402' as const,
    chain: 'solana-devnet',
    destination: seller.address,
    amount,
    url: `${server.url}/stream`,
    reason: 'a metered data stream',
    session,
  })
  const close = (session: string, spent: string) => ({
    chain: 'solana-devnet',
    destination: seller.address,
    url: `${server.url}/stream`,
    session,
    spent,
  })
  const guard = (overrides: Partial<SpendPolicy> = {}): SpendGuard =>
    createSpendGuard({
      policy: policy(overrides),
      ledgerPath,
      approver: async () => true,
      now: () => NOW,
    })

  it('writes a close record that counts nothing toward the daily cap', async () => {
    const g = guard()
    await g.authorize(open('chan1'))
    const record = await g.recordSessionClose?.(close('chan1', '0.2'))
    expect(record).toMatchObject({
      amount: '0',
      session: 'chan1',
      sessionSpent: '0.2',
      record: 'session-closed',
    })
    expect((await g.budget()).spent).toBe('1')
    expect((await ledger()).at(-1)).toEqual(record)
  })

  it('leaves a close record out of the payments a minute', async () => {
    const g = guard({
      x402: {
        services: [{ match: server.url, category: 'streams' }],
        categoryBudgets: { streams: '10' },
        paymentsPerMinute: 2,
      },
    })
    await g.authorize(open('chan1'))
    await g.recordSessionClose?.(close('chan1', '0.5'))
    await expect(g.authorize(open('chan2'))).resolves.toMatchObject({ session: 'chan2' })
  })

  it('refuses a close for an unknown session, a spend above the deposit, or a negative spend', async () => {
    const g = guard()
    await g.authorize(open('chan1'))
    await expect(g.recordSessionClose?.(close('chan2', '0.1'))).rejects.toThrow(RangeError)
    await expect(g.recordSessionClose?.(close('chan1', '1.01'))).rejects.toThrow(
      'above its deposit',
    )
    await expect(g.recordSessionClose?.(close('chan1', '-1'))).rejects.toThrow(RangeError)
    expect(await ledger()).toHaveLength(1)
  })

  it('writes a session close only through recordSessionClose', async () => {
    const g = guard()
    await g.authorize(open('chan1'))
    await expect(
      g.record?.({
        action: 'x402',
        chain: 'solana-devnet',
        destination: seller.address,
        amount: '0',
        session: 'chan1',
        sessionSpent: '0.1',
        record: 'session-closed',
      }),
    ).rejects.toThrow('recordSessionClose')
    expect(await ledger()).toHaveLength(1)
  })

  it('refuses a second close, or one that names another payee or URL', async () => {
    const g = guard()
    await g.authorize(open('chan1'))
    await expect(
      g.recordSessionClose?.({ ...close('chan1', '0.1'), destination: payer.address }),
    ).rejects.toThrow('another chain, payee or URL')
    await expect(
      g.recordSessionClose?.({ ...close('chan1', '0.1'), url: `${server.url}/other` }),
    ).rejects.toThrow('another chain, payee or URL')
    await g.recordSessionClose?.(close('chan1', '0.1'))
    await expect(g.recordSessionClose?.(close('chan1', '0.1'))).rejects.toThrow('already records')
    expect(await ledger()).toHaveLength(2)
  })

  it('refuses a ledger whose session spend or session id is corrupt', async () => {
    const entry = {
      at: NOW.toISOString(),
      day: '2026-10-21',
      action: 'x402',
      chain: 'solana-devnet',
      destination: seller.address,
      amount: '0',
      session: 'chan1',
    }
    for (const corrupt of [
      { ...entry, sessionSpent: 'lots' },
      { ...entry, sessionSpent: 5 },
      { ...entry, session: 7 },
      { ...entry, record: 'session-closed' },
      { ...entry, record: 'session-closed', sessionSpent: '0.1', session: '' },
    ]) {
      await writeFile(ledgerPath, `${JSON.stringify(corrupt)}\n`)
      const error = await refusal(guard().budget())
      expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED')).toBe(true)
    }
  })
})
