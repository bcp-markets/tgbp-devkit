/**
 * x402 on Solana: the middleware's Solana terms, and the client against an
 * in-memory RPC that serves SPL token accounts for the registry's devnet tGBP
 * mint. Transactions are built and signed for real; only the network and the
 * facilitator are faked. One test hands the client's payment to x402's own
 * Solana facilitator, so the shape it builds is the shape a facilitator takes.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Address,
  generateKeyPairSigner,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type KeyPairSigner,
  none,
  type Rpc,
  type SolanaRpcApi,
  verifySignature,
} from '@solana/kit'
import {
  AccountState,
  findAssociatedTokenPda,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { ExactSvmScheme as ExactSvmFacilitator } from '@x402/svm/exact/facilitator'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSpendGuard, type SpendGuard, type SpendPolicy } from '../src/agent/index.js'
import { ReceiptLedger, verifyLedger } from '../src/agent/receipts.js'
import type { SolanaTokenDeployment } from '../src/registry/index.js'
import {
  createTgbpSolanaPaymentFetch,
  quoteTgbpPayment,
  TGBP_SOLANA_DEVNET,
} from '../src/x402/client.js'
import { tgbpPaymentMiddleware, tgbpPrice, x402Network } from '../src/x402/server.js'
import { paymentKey, settleOnce } from '../src/x402/settlement.js'
import { fakeFacilitator, serve } from './x402-fakes.js'

const token = TGBP_SOLANA_DEVNET
const mint = token.address as Address
const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
/** 5p at 9 decimals. */
const FIVE_PENCE = 50_000_000n
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N'
const LAST_VALID_BLOCK_HEIGHT = 1_000n
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
const PAYER_EVM = '0x2222222222222222222222222222222222222222'
/** A transaction signature as a Solana facilitator reports it: 64 bytes in base58. */
const SIGNATURE = '5'.repeat(88)

let accounts: Map<Address, Uint8Array>
/** The block heights the RPC reports, in turn; the last one repeats. A thrown error is thrown. */
let heights: (bigint | Error)[]
/** The commitment of every block height read. */
let heightCommitments: unknown[]
let payer: KeyPairSigner
let payTo: Address
let feePayer: Address

/** An RPC that serves the token accounts in `accounts` and a fixed blockhash. */
const rpc = {
  getAccountInfo: (address: Address) => ({
    send: async () => {
      const data = accounts.get(address)
      return {
        context: { slot: 1n },
        value: data
          ? {
              owner: TOKEN_PROGRAM_ADDRESS,
              data: [getBase64Decoder().decode(data), 'base64'],
              executable: false,
              lamports: 2_039_280n,
              rentEpoch: 0n,
              space: BigInt(data.length),
            }
          : null,
      }
    },
  }),
  getLatestBlockhash: () => ({
    send: async () => ({
      context: { slot: 1n },
      value: { blockhash: BLOCKHASH, lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT },
    }),
  }),
  getBlockHeight: (config?: { commitment?: unknown }) => ({
    send: async () => {
      heightCommitments.push(config?.commitment)
      const height = heights.length > 1 ? heights.shift() : heights[0]
      if (height instanceof Error) throw height
      return height
    },
  }),
} as unknown as Rpc<SolanaRpcApi>

async function ata(owner: Address): Promise<Address> {
  const [pda] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS })
  return pda
}

async function fund(owner: Address, amount: bigint, state = AccountState.Initialized) {
  const data = getTokenEncoder().encode({
    mint,
    owner,
    amount,
    delegate: none(),
    state,
    isNative: none(),
    delegatedAmount: 0n,
    closeAuthority: none(),
  })
  accounts.set(await ata(owner), new Uint8Array(data))
}

/** A server that answers every request with 402 and these terms, to test what the client refuses to sign. */
async function serveTerms(paymentRequired: Record<string, unknown>) {
  const app = express()
  app.use((_req, res) => {
    const header = Buffer.from(JSON.stringify(paymentRequired)).toString('base64')
    res.status(402).set('PAYMENT-REQUIRED', header).json({})
  })
  return serve(app)
}

function decodeHeader(value: string | null): Record<string, unknown> {
  if (value === null) throw new Error('header missing')
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
}

/** The instructions and fee payer of a base64 wire transaction, with its signatures. */
function decode(transaction: string) {
  const { messageBytes, signatures } = getTransactionDecoder().decode(
    getBase64Encoder().encode(transaction),
  )
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes)
  if (!('instructions' in message)) throw new Error(`a version ${message.version} message`)
  const keys = message.staticAccounts
  const instructions = message.instructions.map((ix) => ({
    program: keys[ix.programAddressIndex],
    accounts: (ix.accountIndices ?? []).map((i) => keys[i]),
    data: ix.data ?? new Uint8Array(),
  }))
  return { feePayer: keys[0], instructions, messageBytes, signatures }
}

beforeEach(async () => {
  accounts = new Map()
  // 100 blocks, about 40 seconds, before the blockhash expires.
  heights = [LAST_VALID_BLOCK_HEIGHT - 100n]
  heightCommitments = []
  payer = await generateKeyPairSigner()
  payTo = (await generateKeyPairSigner()).address
  feePayer = (await generateKeyPairSigner()).address
})

describe('tgbpPrice on Solana', () => {
  it('prices 5p as 5 * 10^7 base units of the tGBP SPL mint', () => {
    expect(tgbpPrice(5, token)).toEqual({ asset: mint, amount: FIVE_PENCE.toString(), extra: {} })
  })

  it('names Solana devnet by its CAIP-2 id', () => {
    expect(x402Network(token)).toBe(NETWORK)
  })
})

describe('tgbpPaymentMiddleware on Solana', () => {
  let server: Awaited<ReturnType<typeof serve>> | undefined
  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it("answers an unpaid request with 402 and terms for the tGBP mint, 5p in base units, and the facilitator's fee payer", async () => {
    const fake = fakeFacilitator(NETWORK, { feePayer })
    const app = express()
    app.use(
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo } },
        token,
        facilitator: fake.facilitator,
      }),
    )
    app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
    server = await serve(app)

    const response = await fetch(`${server.url}/quote`)
    expect(response.status).toBe(402)
    const required = decodeHeader(response.headers.get('PAYMENT-REQUIRED'))
    expect(required.accepts).toEqual([
      {
        scheme: 'exact',
        network: NETWORK,
        asset: mint,
        amount: '50000000',
        payTo,
        maxTimeoutSeconds: 300,
        extra: { feePayer },
      },
    ])
    expect(required.extensions).toBeUndefined()
  })

  it('publishes no terms when the facilitator names no Solana fee payer', async () => {
    const app = express()
    app.use(
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo } },
        token,
        facilitator: fakeFacilitator(NETWORK).facilitator,
      }),
    )
    app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
    server = await serve(app)
    const response = await fetch(`${server.url}/quote`)
    expect(response.status).not.toBe(402)
    expect(response.status).not.toBe(200)
  })

  it('refuses a payTo that is not a Solana address, and the tGBP mint as payTo', () => {
    const middleware = (to: string) =>
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo: to } },
        token,
        facilitator: fakeFacilitator(NETWORK, { feePayer }).facilitator,
        syncFacilitatorOnStart: false,
      })
    expect(() => middleware('0x1111111111111111111111111111111111111111')).toThrow(
      'is not a Solana address',
    )
    expect(() => middleware(mint)).toThrow('payTo is the tGBP mint')
  })
})

describe('paymentKey on Solana', () => {
  const payment = (transaction: string, extra: Record<string, unknown> = {}): PaymentPayload =>
    ({
      x402Version: 2,
      accepted: { network: NETWORK },
      payload: { transaction, ...extra },
    }) as unknown as PaymentPayload
  /** A wire transaction: the fee payer's slot, the payer's signature, then the message. */
  const wire = (feePayerSlot: number, payerSignature: number, tail: number[] = [7, 8, 9]) =>
    Buffer.from([
      2,
      ...new Array(64).fill(feePayerSlot),
      ...new Array(64).fill(payerSignature),
      ...tail,
    ])

  it('keys a payment by its transaction message, however it is signed or spelt', () => {
    const key = paymentKey(payment(wire(0, 5).toString('base64')))
    // The fee payer's slot, or a second valid signature the payer makes over the same message.
    expect(paymentKey(payment(wire(1, 5).toString('base64')))).toBe(key)
    expect(paymentKey(payment(wire(0, 6).toString('base64')))).toBe(key)
    // Base64 without its padding decodes to the same bytes.
    expect(paymentKey(payment(wire(0, 5).toString('base64').replace(/=+$/, '')))).toBe(key)
    expect(paymentKey(payment(wire(0, 5, [7, 8, 10]).toString('base64')))).not.toBe(key)
    expect(key.startsWith(`svm:${NETWORK}:`)).toBe(true)
  })

  it.each([
    ['a signature count of 0x80 or more', Buffer.from([0x81, ...new Array(200).fill(1)])],
    ['signatures that run past its end', Buffer.from([2, ...new Array(128).fill(1)])],
    ['no bytes at all', Buffer.from([])],
  ])('refuses a transaction with %s without asking the facilitator', async (_name, bytes) => {
    const facilitator = fakeFacilitator(NETWORK, { feePayer })
    const once = settleOnce(facilitator.facilitator)
    const requirements = { network: NETWORK } as unknown as PaymentRequirements
    const malformed = payment(bytes.toString('base64'))
    expect(await once.verify(malformed, requirements)).toEqual({
      isValid: false,
      invalidReason: 'invalid_exact_svm_payload_transaction',
    })
    expect(await once.settle(malformed, requirements)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_svm_payload_transaction',
      transaction: '',
    })
    expect(facilitator.calls).toEqual({ verify: [], settle: [] })
  })

  it('refuses a malformed transaction for a Solana route even when the payload names another network', async () => {
    const facilitator = fakeFacilitator(NETWORK, { feePayer })
    const once = settleOnce(facilitator.facilitator)
    const requirements = { network: NETWORK } as unknown as PaymentRequirements
    const relabelled = {
      ...payment(Buffer.from([0x81, 1, 2]).toString('base64')),
      accepted: { network: 'eip155:84532' },
    } as unknown as PaymentPayload
    expect(await once.settle(relabelled, requirements)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_svm_payload_transaction',
    })
    expect(facilitator.calls.settle).toEqual([])
  })

  it('refuses a Solana payment with no transaction without asking the facilitator', async () => {
    const facilitator = fakeFacilitator(NETWORK, { feePayer })
    const once = settleOnce(facilitator.facilitator)
    const requirements = { network: NETWORK } as unknown as PaymentRequirements
    const empty = { ...payment(''), payload: {} } as PaymentPayload
    expect(await once.settle(empty, requirements)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_svm_payload_transaction',
    })
    expect(facilitator.calls.settle).toEqual([])
  })

  it('ignores a Permit2 authorization on a Solana payment, so a fake nonce cannot make a new key', () => {
    const transaction = wire(0, 5).toString('base64')
    const key = paymentKey(payment(transaction))
    for (const nonce of ['1', '2']) {
      const forged = payment(transaction, { permit2Authorization: { from: PAYER_EVM, nonce } })
      expect(paymentKey(forged)).toBe(key)
    }
  })
})

describe('createTgbpSolanaPaymentFetch', () => {
  let fake: ReturnType<typeof fakeFacilitator>
  let server: Awaited<ReturnType<typeof serve>>
  let dir: string
  let ledgerPath: string
  let guard: SpendGuard

  /** Pays x402 to `payTo` on Solana devnet, at the local test server, up to 15p a day. */
  const policy = (): SpendPolicy => ({
    version: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    actions: ['x402'],
    chains: ['solana-devnet'],
    destinations: [payTo],
    perTransferCap: '0.10',
    dailyCap: '0.15',
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: server.url, category: 'quotes' }],
      categoryBudgets: { quotes: '0.15' },
      paymentsPerMinute: 10,
    },
  })

  beforeEach(async () => {
    await fund(payer.address, 10n * FIVE_PENCE)
    await fund(payTo, 0n)
    fake = fakeFacilitator(NETWORK, { feePayer }, SIGNATURE)
    const app = express()
    app.use(
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo } },
        token,
        facilitator: fake.facilitator,
      }),
    )
    app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
    server = await serve(app)
    dir = await mkdtemp(join(tmpdir(), 'tgbp-x402-solana-'))
    ledgerPath = join(dir, 'policy.ledger.jsonl')
    guard = createSpendGuard({ policy: policy(), ledgerPath, approver: async () => true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  const REASON = { reason: 'a quote for the user' }

  const pay = (maxPencePerRequest = 10) => {
    const fetchPaid = createTgbpSolanaPaymentFetch({
      rpc,
      signer: payer,
      maxPencePerRequest,
      guard,
    })
    return (input: string, init?: RequestInit) => fetchPaid(input, init, REASON)
  }

  it('writes a signed receipt and its settled outcome for a Solana payment', async () => {
    const receipts = new ReceiptLedger({
      path: join(dir, 'receipts.jsonl'),
      keyPath: join(dir, 'receipt-key.pem'),
    })
    const fetchPaid = createTgbpSolanaPaymentFetch({
      rpc,
      signer: payer,
      maxPencePerRequest: 10,
      guard,
      receipts,
    })
    const { receipt, settlement } = await fetchPaid(`${server.url}/quote`, undefined, REASON)
    expect(receipt).toMatchObject({ id: expect.any(String), outcomeSig: expect.any(String) })
    const [record] = await receipts.receipts()
    expect(record).toMatchObject({
      id: receipt?.id,
      agent: `${NETWORK}:${payer.address}`,
      network: NETWORK,
      asset: token.address,
      payee: { id: payTo },
      payment_amount: { amount: '5', currency: 'GBP' },
    })
    expect(settlement?.transaction).toBeTruthy()
  })

  /** Valid terms for the devnet mint, for a test to spoil one field of. */
  const terms = (accept: Record<string, unknown> = {}) => ({
    x402Version: 2,
    resource: { url: 'http://127.0.0.1/quote' },
    accepts: [
      {
        scheme: 'exact',
        network: NETWORK,
        asset: mint,
        amount: FIVE_PENCE.toString(),
        payTo,
        maxTimeoutSeconds: 300,
        extra: { feePayer },
        ...accept,
      },
    ],
  })

  it('pays 5p with one tGBP transferChecked, two compute-budget instructions and no memo, the facilitator paying the fee', async () => {
    const { response, settlement, amount } = await pay()(`${server.url}/quote`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ quote: 'paid' })
    expect(settlement).toMatchObject({ success: true, network: NETWORK })
    expect(amount).toBe(FIVE_PENCE)

    const [payload] = fake.calls.settle
    if (!payload) throw new Error('the facilitator settled nothing')
    expect(payload.accepted).toMatchObject({ asset: mint, amount: '50000000', payTo })
    const tx = decode((payload.payload as { transaction: string }).transaction)
    expect(tx.feePayer).toBe(feePayer)
    expect(tx.instructions.map((ix) => ix.program)).toEqual([
      COMPUTE_BUDGET,
      COMPUTE_BUDGET,
      TOKEN_PROGRAM_ADDRESS,
    ])
    const [limit, price, transfer] = tx.instructions
    expect(limit?.data[0]).toBe(2)
    expect(price?.data[0]).toBe(3)
    // transferChecked: discriminator 12, amount (u64 LE), decimals.
    const data = transfer?.data ?? new Uint8Array()
    expect(data[0]).toBe(12)
    expect(new DataView(data.buffer, data.byteOffset).getBigUint64(1, true)).toBe(FIVE_PENCE)
    expect(data[9]).toBe(9)
    expect(transfer?.accounts).toEqual([
      await ata(payer.address),
      mint,
      await ata(payTo),
      payer.address,
    ])

    // The fee payer's slot waits for the facilitator; the payer's signature is valid.
    expect(tx.signatures[feePayer]).toBeNull()
    const signature = tx.signatures[payer.address]
    if (!signature) throw new Error('the payer did not sign')
    expect(await verifySignature(payer.keyPair.publicKey, signature, tx.messageBytes)).toBe(true)
  })

  it('signs two equal payments on one blockhash as two transactions', async () => {
    await pay()(`${server.url}/quote`)
    await pay()(`${server.url}/quote`)
    const [first, second] = fake.calls.settle.map(
      (payload) => (payload.payload as { transaction: string }).transaction,
    )
    expect(first).toBeDefined()
    expect(second).not.toBe(first)
  })

  it("builds a payment x402's own Solana facilitator verifies", async () => {
    // The facilitator imports the payer's public key as non-extractable, which
    // @solana/kit 8 refuses to verify with; marking it extractable changes nothing else.
    const importKey = crypto.subtle.importKey.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((
      format: 'raw',
      data: BufferSource,
      algorithm: string,
      _extractable: boolean,
      usages: KeyUsage[],
    ) => importKey(format, data, algorithm, true, usages)) as typeof crypto.subtle.importKey)
    await pay()(`${server.url}/quote`)
    const [payload] = fake.calls.settle
    if (!payload) throw new Error('the facilitator settled nothing')
    let simulated: string | undefined
    const facilitator = new ExactSvmFacilitator({
      getAddresses: () => [feePayer],
      signTransaction: async () => {
        throw new Error('verify signs nothing')
      },
      simulateTransaction: async (transaction: string) => {
        simulated = transaction
      },
      sendTransaction: async () => {
        throw new Error('verify sends nothing')
      },
      confirmTransaction: async () => {
        throw new Error('verify confirms nothing')
      },
    } as never)
    const result = await facilitator.verify(payload, payload.accepted as PaymentRequirements)
    expect(result).toMatchObject({ isValid: true, payer: payer.address })
    expect(simulated).toBe((payload.payload as { transaction: string }).transaction)
  })

  it('records the payment in the ledger with the Solana chain and payee', async () => {
    await pay()(`${server.url}/quote`)
    const [entry] = (await readFile(ledgerPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(entry).toMatchObject({
      action: 'x402',
      chain: 'solana-devnet',
      destination: payTo,
      amount: '0.05',
      url: `${server.url}/quote`,
    })
  })

  it('quotes a Solana route without signing or asking the guard', async () => {
    const quote = await quoteTgbpPayment(`${server.url}/quote`, undefined, { token })
    expect(quote).toEqual({
      free: false,
      url: `${server.url}/quote`,
      amount: FIVE_PENCE,
      payTo,
      network: NETWORK,
    })
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('throws PAYMENT_OVER_LIMIT and signs nothing when the price is above the limit', async () => {
    await expect(pay(4)(`${server.url}/quote`)).rejects.toMatchObject({
      code: 'PAYMENT_OVER_LIMIT',
    })
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('throws ADDRESS_BANNED and signs nothing when the payer’s token account is frozen', async () => {
    await fund(payer.address, 10n * FIVE_PENCE, AccountState.Frozen)
    await expect(pay()(`${server.url}/quote`)).rejects.toMatchObject({
      code: 'ADDRESS_BANNED',
      details: { address: payer.address },
    })
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('throws ADDRESS_BANNED when the payee’s token account is frozen', async () => {
    await fund(payTo, 0n, AccountState.Frozen)
    await expect(pay()(`${server.url}/quote`)).rejects.toMatchObject({
      code: 'ADDRESS_BANNED',
      details: { address: payTo },
    })
  })

  it('throws INSUFFICIENT_BALANCE when the payer holds less than the price', async () => {
    await fund(payer.address, FIVE_PENCE - 1n)
    await expect(pay()(`${server.url}/quote`)).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
      details: { balance: FIVE_PENCE - 1n, needed: FIVE_PENCE },
    })
  })

  it('throws PAYMENT_NOT_OFFERED and records nothing when the payee has no tGBP token account', async () => {
    accounts.delete(await ata(payTo))
    await expect(pay()(`${server.url}/quote`)).rejects.toMatchObject({
      code: 'PAYMENT_NOT_OFFERED',
      details: { payTo },
    })
    await expect(readFile(ledgerPath, 'utf8')).rejects.toThrow()
  })

  it.each([
    ['asks for a memo', { extra: { feePayer, memo: 'order-1' } }],
    ['names the payer as fee payer', { extra: { feePayer: '<payer>' } }],
    ['names no fee payer', { extra: {} }],
    ['asks for another mint', { asset: TOKEN_PROGRAM_ADDRESS }],
    ['names the mint as payee', { payTo: mint }],
    ['names an EVM payee', { payTo: '0x1111111111111111111111111111111111111111' }],
    ['asks for a window over 600 seconds', { maxTimeoutSeconds: 601 }],
    ['is on another network', { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }],
  ])('throws PAYMENT_NOT_OFFERED and signs nothing for an offer that %s', async (_name, spoil) => {
    const spoilt = JSON.parse(JSON.stringify(spoil).replace('<payer>', payer.address))
    const terms402 = await serveTerms(terms(spoilt))
    const x402 = policy().x402
    if (!x402) throw new Error('the policy lists no x402 services')
    try {
      const fetchPaid = createTgbpSolanaPaymentFetch({
        rpc,
        signer: payer,
        maxPencePerRequest: 10,
        guard: createSpendGuard({
          policy: {
            ...policy(),
            x402: { ...x402, services: [{ match: terms402.url, category: 'quotes' }] },
          },
          ledgerPath,
          approver: async () => true,
        }),
      })
      await expect(fetchPaid(`${terms402.url}/quote`, undefined, REASON)).rejects.toMatchObject({
        code: 'PAYMENT_NOT_OFFERED',
      })
      await expect(readFile(ledgerPath, 'utf8')).rejects.toThrow()
    } finally {
      await terms402.close()
    }
  })

  it('throws PAYMENT_REFUSED with the last valid block height when settlement fails', async () => {
    fake.failSettleWith('transaction_failed')
    const error = await pay()(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_REFUSED',
      details: { lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT, payer: payer.address, payTo },
    })
  })

  it('keeps a payment whose Solana send failed pending, since the cluster may still land it', async () => {
    fake.failSettleWith('invalid_exact_svm_transaction_failed')
    // The blockhash has expired, so the client stops at the first pending answer.
    heights = [LAST_VALID_BLOCK_HEIGHT]
    const error = await pay()(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      message: expect.stringContaining('after block height 1000'),
      details: { lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT, reason: 'settlement_pending' },
    })
    // The same payment, sent again, stays pending: no paid response until it lands.
    const [sent] = fake.calls.settle
    fake.failSettleWith('transaction_failed')
    const again = await fetch(`${server.url}/quote`, {
      headers: { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(sent)).toString('base64') },
    })
    expect(again.status).toBe(503)
  })

  it('throws PAYMENT_UNCONFIRMED until the blockhash expires when the paid request fails', async () => {
    let calls = 0
    const fetchPaid = createTgbpSolanaPaymentFetch({
      rpc,
      signer: payer,
      maxPencePerRequest: 10,
      guard,
      fetch: async (request) => {
        calls += 1
        if (calls === 2) throw new TypeError('socket hang up')
        return fetch(request)
      },
    })
    const error = await fetchPaid(`${server.url}/quote`, undefined, REASON).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      message: expect.stringContaining(`after block height ${LAST_VALID_BLOCK_HEIGHT}`),
      details: { lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT },
    })
  })

  /** A payment fetch that records the PAYMENT-SIGNATURE header of every paid request it sends. */
  const payRecording = (fetchFn: typeof fetch = fetch, receipts?: ReceiptLedger) => {
    const signatures: string[] = []
    const fetchPaid = createTgbpSolanaPaymentFetch({
      rpc,
      signer: payer,
      maxPencePerRequest: 10,
      guard,
      ...(receipts === undefined ? {} : { receipts }),
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const signature = request.headers.get('PAYMENT-SIGNATURE')
        if (signature !== null) signatures.push(signature)
        return fetchFn(request)
      },
    })
    return {
      signatures,
      pay: (input: string, init?: RequestInit) => fetchPaid(input, init, REASON),
    }
  }

  it('waits Retry-After and resends the same payment while settlement is pending, then returns the response', async () => {
    // The x402 server retries a pending settlement once itself, so two pending answers reach the client as one 503.
    fake.pendTimes(2)
    const { signatures, pay: payPending } = payRecording()
    const { response, settlement } = await payPending(`${server.url}/quote`)
    expect(response.status).toBe(200)
    expect(settlement).toMatchObject({ success: true, transaction: SIGNATURE })
    // One transaction, sent twice: the client never signed a second payment.
    expect(signatures).toHaveLength(2)
    expect(signatures[1]).toBe(signatures[0])
    // The client read how long the blockhash has left, at confirmed commitment.
    expect(heightCommitments).toEqual(['confirmed'])
  })

  it('stops resending once the blockhash expires and throws PAYMENT_UNCONFIRMED with the signature', async () => {
    fake.pend()
    // 5 blocks (2 seconds) left at the first pending answer; expired at the second.
    heights = [LAST_VALID_BLOCK_HEIGHT - 5n, LAST_VALID_BLOCK_HEIGHT]
    const { signatures, pay: payPending } = payRecording()
    const error = await payPending(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      details: {
        payer: payer.address,
        transaction: SIGNATURE,
        reason: 'settlement_pending',
        lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT,
      },
    })
    expect(signatures).toHaveLength(2)
    expect(signatures[1]).toBe(signatures[0])
  })

  it('stops resending when the block height cannot be read, since the time left is unknown', async () => {
    fake.pend()
    heights = [new Error('rpc down')]
    const { signatures, pay: payPending } = payRecording()
    const error = await payPending(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      details: { transaction: SIGNATURE, reason: 'settlement_pending' },
      cause: { message: 'rpc down' },
    })
    expect(signatures).toHaveLength(1)
  })

  /** A PAYMENT-RESPONSE header carrying `settlement`, as an x402 server encodes it. */
  const settleHeader = (settlement: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ network: NETWORK, ...settlement })).toString('base64')

  it('stops resending once the payment window passes, even while the RPC reports blocks left', async () => {
    fake.pend()
    const realNow = Date.now
    let skew = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew)
    const { signatures, pay: payPending } = payRecording(async (request) => {
      const response = await fetch(request)
      // A stalled cluster: the height never moves, but the clock passes the 600-second window.
      if (response.status === 503) skew = 601_000
      return response
    })
    const error = await payPending(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      details: { transaction: SIGNATURE, reason: 'settlement_pending' },
    })
    expect(signatures).toHaveLength(1)
  })

  it('throws PAYMENT_UNCONFIRMED for a refusal that says the Solana send failed', async () => {
    const { pay: payRefused } = payRecording(
      refusedNaming('', 'invalid_exact_svm_transaction_failed'),
    )
    const error = await payRefused(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      details: { reason: 'invalid_exact_svm_transaction_failed' },
    })
  })

  /** A paid request answered 402 with a failed settlement naming `transaction`. */
  const refusedNaming =
    (transaction: string, errorReason = 'transaction_failed') =>
    (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      if (!request.headers.has('PAYMENT-SIGNATURE')) return fetch(request)
      const header = settleHeader({ success: false, errorReason, transaction })
      return Promise.resolve(
        new Response('{}', { status: 402, headers: { 'PAYMENT-RESPONSE': header } }),
      )
    }

  it('throws PAYMENT_UNCONFIRMED for a refusal that names a Solana signature, and records when it may still land', async () => {
    const receipts = new ReceiptLedger({
      path: join(dir, 'receipts.jsonl'),
      keyPath: join(dir, 'receipt-key.pem'),
    })
    const { pay: payRefused } = payRecording(refusedNaming(SIGNATURE), receipts)
    const error = await payRefused(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
      details: { transaction: SIGNATURE, lastValidBlockHeight: LAST_VALID_BLOCK_HEIGHT },
    })
    const [record] = await receipts.receipts()
    expect(record).toMatchObject({
      outcome: 'unconfirmed',
      error: 'PAYMENT_UNCONFIRMED',
      last_valid_block_height: '1000',
    })
    expect(record).not.toHaveProperty('deadline')
    expect(await verifyLedger(receipts.path, await receipts.publicKey())).toMatchObject({
      ok: true,
    })
  })

  it('throws PAYMENT_REFUSED for a refusal whose transaction is not a Solana signature, and echoes none', async () => {
    const { pay: payRefused } = payRecording(refusedNaming(`0x${'ab'.repeat(32)}`))
    const error = await payRefused(`${server.url}/quote`).catch((e: unknown) => e)
    expect(error).toMatchObject({
      code: 'PAYMENT_REFUSED',
      details: { reason: 'transaction_failed' },
    })
    expect((error as { details: object }).details).not.toHaveProperty('transaction')
  })

  it('refuses to build a payment fetch without a Solana signer or a spend guard', () => {
    expect(() =>
      createTgbpSolanaPaymentFetch({ rpc, signer: {} as never, maxPencePerRequest: 10, guard }),
    ).toThrow('Solana `signer`')
    expect(() =>
      createTgbpSolanaPaymentFetch({
        rpc,
        signer: payer,
        maxPencePerRequest: 10,
        guard: {} as never,
      }),
    ).toThrow('spend guard')
  })
})

describe('createTgbpSolanaPaymentFetch payee screening', () => {
  /** Solana mainnet's CAIP-2 id. */
  const MAINNET_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
  /** The devnet mint on Solana mainnet's cluster, so the in-memory RPC still serves it. */
  const mainnet = (): SolanaTokenDeployment => ({
    ...token,
    chain: 'solana',
    cluster: 'mainnet-beta',
    network: 'mainnet',
  })

  let fake: ReturnType<typeof fakeFacilitator>
  let server: Awaited<ReturnType<typeof serve>>
  let dir: string
  let ledgerPath: string
  let receipts: ReceiptLedger
  let signTransactions: ReturnType<typeof vi.fn>

  /** Serves `GET /quote` for 5p on `paymentToken`'s cluster, paid to `payTo`. */
  async function serveQuote(paymentToken: SolanaTokenDeployment) {
    fake = fakeFacilitator(x402Network(paymentToken), { feePayer }, SIGNATURE)
    const app = express()
    app.use(
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo } },
        token: paymentToken,
        facilitator: fake.facilitator,
      }),
    )
    app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
    server = await serve(app)
  }

  /** A guard that pays `payTo` on `chain`, with the payee screening rules given. */
  const screeningGuard = (
    chain: string,
    rules: Partial<NonNullable<SpendPolicy['x402']>> = {},
  ): SpendGuard =>
    createSpendGuard({
      policy: {
        version: 1,
        expiresAt: '2099-01-01T00:00:00Z',
        actions: ['x402'],
        chains: [chain],
        destinations: [payTo],
        perTransferCap: '0.10',
        dailyCap: '0.15',
        redemptionApprovalAbove: '0',
        x402: {
          services: [{ match: server.url, category: 'quotes' }],
          categoryBudgets: { quotes: '0.15' },
          paymentsPerMinute: 10,
          ...rules,
        },
      },
      ledgerPath,
      approver: async () => true,
    })

  /** The API's answer for the payee on `solana`, with the verdict given. */
  const screen = (verdict: string, extra: Record<string, unknown> = {}) => ({
    chain: 'solana',
    address: payTo,
    verdict,
    riskScore: verdict === 'unavailable' ? null : 4.5,
    directHit: verdict === 'ofac',
    sanctionsDesignations: verdict === 'ofac' ? ['SDN'] : [],
    screenedAt: '2026-12-07T12:00:00.000Z',
    fromCache: false,
    ...extra,
  })

  /** An API client whose screen answers `data`. */
  const screener = (data: unknown) => ({
    screenAddress: vi.fn(async () => ({ success: true as const, data: data as never })),
  })

  const payScreened = (
    api: Parameters<typeof createTgbpSolanaPaymentFetch>[0]['api'],
    spendGuard: SpendGuard,
    paymentToken: SolanaTokenDeployment,
  ) => {
    const fetchPaid = createTgbpSolanaPaymentFetch({
      rpc,
      signer: { address: payer.address, signTransactions } as never,
      maxPencePerRequest: 10,
      token: paymentToken,
      guard: spendGuard,
      receipts,
      ...(api ? { api } : {}),
    })
    return fetchPaid(`${server.url}/quote`, undefined, { reason: 'a quote for the user' })
  }

  const spendLedger = async () =>
    (await readFile(ledgerPath, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  /** Nothing was signed, settled or reserved, and the one receipt is a refusal carrying the screen. */
  async function expectRefusedUnsigned(error: unknown, code: string, rule: string) {
    expect(error).toMatchObject({ code, details: { rule } })
    expect(signTransactions).not.toHaveBeenCalled()
    expect(fake.calls.verify).toHaveLength(0)
    expect(fake.calls.settle).toHaveLength(0)
    expect(await spendLedger()).toEqual([])
    const [receipt, ...rest] = await receipts.receipts()
    expect(rest).toEqual([])
    expect(receipt).toMatchObject({
      outcome: 'refused',
      network: MAINNET_NETWORK,
      payee: { id: payTo },
      authority: { rule },
      screening: (error as { details: { screening: unknown } }).details.screening,
    })
  }

  beforeEach(async () => {
    await fund(payer.address, 10n * FIVE_PENCE)
    await fund(payTo, 0n)
    signTransactions = vi.fn(payer.signTransactions)
    dir = await mkdtemp(join(tmpdir(), 'tgbp-x402-solana-screen-'))
    ledgerPath = join(dir, 'policy.ledger.jsonl')
    receipts = new ReceiptLedger({
      path: join(dir, 'receipts.jsonl'),
      keyPath: join(dir, 'receipt-key.pem'),
    })
  })

  afterEach(async () => {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('screens the Solana payee on the solana chain, its base58 case intact, and pays a low-risk payee', async () => {
    await serveQuote(mainnet())
    const api = screener(screen('low'))
    const paid = await payScreened(api, screeningGuard('solana'), mainnet())
    expect(api.screenAddress).toHaveBeenCalledWith(
      { chain: 'solana', address: payTo },
      { retry: false },
    )
    expect(paid.settlement).toMatchObject({ success: true, network: MAINNET_NETWORK })
    expect(signTransactions).toHaveBeenCalledOnce()
    const recorded = {
      verdict: 'low',
      chain: 'solana',
      riskScore: 4.5,
      directHit: false,
      sanctionsDesignations: [],
      screenedAt: '2026-12-07T12:00:00.000Z',
      fromCache: false,
    }
    expect(paid.screening).toEqual(recorded)
    const [entry] = await spendLedger()
    expect(entry).toMatchObject({
      action: 'x402',
      chain: 'solana',
      destination: payTo,
      screening: recorded,
    })
    const [receipt] = await receipts.receipts()
    expect(receipt).toMatchObject({ outcome: 'settled', screening: recorded })
  })

  it.each(['high', 'ofac'])(
    'refuses a %s-risk Solana payee with PAYEE_HIGH_RISK, signing nothing',
    async (verdict) => {
      await serveQuote(mainnet())
      const error = await payScreened(
        screener(screen(verdict)),
        screeningGuard('solana', { allowUnscreenedPayee: true }),
        mainnet(),
      ).catch((e: unknown) => e)
      await expectRefusedUnsigned(error, 'PAYEE_HIGH_RISK', 'payeeRiskThreshold')
      expect(error).toMatchObject({
        details: { payTo, threshold: 'high', screening: { verdict, chain: 'solana' } },
      })
    },
  )

  it('refuses with PAYEE_UNSCREENED when no API client is configured on Solana mainnet', async () => {
    await serveQuote(mainnet())
    const error = await payScreened(undefined, screeningGuard('solana'), mainnet()).catch(
      (e: unknown) => e,
    )
    await expectRefusedUnsigned(error, 'PAYEE_UNSCREENED', 'allowUnscreenedPayee')
    expect(error).toMatchObject({ details: { screening: { verdict: 'unavailable' } } })
  })

  it('refuses a screen that echoes the payee in another case, even when the policy allows unscreened payees', async () => {
    await serveQuote(mainnet())
    const swapped = [...payTo]
      .map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
      .join('')
    const error = await payScreened(
      screener(screen('low', { address: swapped })),
      screeningGuard('solana', { allowUnscreenedPayee: true }),
      mainnet(),
    ).catch((e: unknown) => e)
    await expectRefusedUnsigned(error, 'PAYEE_UNSCREENED', 'payeeRiskThreshold')
    expect(error).toMatchObject({ details: { screening: { unreadable: true } } })
  })

  it('skips the screen on devnet, records it as skipped, and pays', async () => {
    await serveQuote(token)
    const api = screener(screen('ofac'))
    const paid = await payScreened(api, screeningGuard('solana-devnet'), token)
    expect(api.screenAddress).not.toHaveBeenCalled()
    expect(paid.settlement).toMatchObject({ success: true, network: NETWORK })
    expect(paid.screening).toEqual({ verdict: 'skipped', reason: 'testnet' })
    const [entry] = await spendLedger()
    expect(entry).toMatchObject({ screening: { verdict: 'skipped', reason: 'testnet' } })
  })

  it('takes testnet from the cluster, not the label: devnet labelled mainnet skips, mainnet labelled testnet is screened', async () => {
    await serveQuote(token)
    const skipApi = screener(screen('ofac'))
    const skipped = await payScreened(skipApi, screeningGuard('solana-devnet'), {
      ...token,
      network: 'mainnet',
    })
    expect(skipApi.screenAddress).not.toHaveBeenCalled()
    expect(skipped.screening).toEqual({ verdict: 'skipped', reason: 'testnet' })
    await server.close()

    await serveQuote(mainnet())
    const screenApi = screener(screen('high'))
    const error = await payScreened(screenApi, screeningGuard('solana'), {
      ...mainnet(),
      network: 'testnet',
    }).catch((e: unknown) => e)
    expect(screenApi.screenAddress).toHaveBeenCalledOnce()
    expect(error).toMatchObject({ code: 'PAYEE_HIGH_RISK' })
  })
})
