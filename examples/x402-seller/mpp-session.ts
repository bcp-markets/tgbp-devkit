/**
 * An MPP (Machine Payments Protocol) `session` on Solana devnet, priced per
 * unit in tGBP: the buyer escrows a deposit in a payment channel once, then
 * pays each unit with an off-chain voucher, a signed running total. Closing
 * settles the last voucher and returns the rest of the deposit.
 *
 * It runs on `@solana/mpp`'s session method, in pull mode with client-signed
 * vouchers. The buyer signs the transaction that opens the channel and needs
 * no SOL: the seller is the channel's operator, so it pays the open
 * transaction's fee and the channel's rent, and it signs and pays for the
 * close. One seller key is operator, merchant and recipient.
 *
 * Wire shape (https://mpp.dev/protocol.md):
 * - Challenge: `WWW-Authenticate: Payment method="solana", intent="session"`,
 *   whose `request` names the tGBP mint, its decimals, the network, the
 *   seller, the most a session may escrow (`cap`) and the unit price
 *   (`minVoucherDelta`).
 * - Credential: `Authorization: Payment <...>`, whose `payload.action` is
 *   `open`, `voucher` or `close`.
 * - Receipt: `Payment-Receipt`, whose `reference` is the open or close
 *   transaction's signature, or `<channel>:<total>` for a voucher.
 */
import { randomBytes } from 'node:crypto'
import type { Rpc, SolanaRpcApi, TransactionPartialSigner } from '@solana/kit'
import { Mppx, type SessionStore, session } from '@solana/mpp/server'
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import type {
  Request as ExpressRequest,
  Response as ExpressResponse,
  RequestHandler,
} from 'express'
import { Credential } from 'mppx'

import { formatAmount } from '../../src/amount.js'
import type { SolanaTokenDeployment } from '../../src/registry/index.js'
import { penceToBaseUnits } from '../../src/x402/token.js'

/** The price of one streamed unit, in whole pence of tGBP. */
export const UNIT_PENCE = 1

/** The most one session may escrow, in whole pence of tGBP. */
export const SESSION_CAP_PENCE = 500

/** Why the seller refused a voucher before the session method saw it. */
export const VOUCHER_REPLAYED = 'voucher-replayed'
export const VOUCHER_NOT_RISING = 'voucher-not-rising'
/** A credential the session method could not verify, which it reports as an internal error. */
export const PAYMENT_NOT_VERIFIED = 'payment-not-verified'

export interface MppSessionOnSolanaOptions {
  /** tGBP on Solana devnet. */
  token: SolanaTokenDeployment
  /**
   * The seller's key: the channel's operator and merchant, and the recipient of every
   * voucher. It needs a little devnet SOL for the open and close transactions.
   */
  seller: TransactionPartialSigner
  /** Sends and confirms the open transaction, and sends the close transaction. */
  rpc: Rpc<SolanaRpcApi>
  /** Where a challenge's recent blockhash and slot come from. Defaults to the cluster's public RPC. */
  rpcUrl?: string
  /** The price of one unit, in whole pence. Defaults to `UNIT_PENCE`. */
  unitPence?: number
  /** The most one session may escrow, in whole pence. Defaults to `SESSION_CAP_PENCE`. */
  capPence?: number
  /** Binds each challenge to its contents. Defaults to a random key per process. */
  secretKey?: string
  /** Where the session method keeps each channel's state. Defaults to memory. */
  store?: SessionStore
}

/**
 * The Express handler for `GET /stream`: one paid unit per request.
 *
 * - An unpaid request gets 402 and a `session` challenge.
 * - An `open` credential opens the channel on chain, and answers with the
 *   channel id and the open transaction's signature as the receipt.
 * - A `voucher` credential pays one unit, and answers `{ unit, paidWith }`.
 * - A `close` credential settles the highest voucher and returns the rest of
 *   the deposit, in one transaction, whose signature is the receipt.
 *
 * Before the session method runs, the seller checks each voucher against the
 * last one it served on that channel: a voucher that does not rise by at
 * least the unit price gets 402 with a fresh challenge and the reason in
 * `error`, and the route does not run. The session method alone would serve
 * a replayed voucher again, as an idempotent replay.
 */
export function mppSessionOnSolana({
  token,
  seller,
  rpc,
  rpcUrl,
  unitPence = UNIT_PENCE,
  capPence = SESSION_CAP_PENCE,
  secretKey = randomBytes(32).toString('hex'),
  store,
}: MppSessionOnSolanaOptions): RequestHandler {
  if (token.family !== 'solana') throw new TypeError('MPP sessions here run on Solana only')
  const unitPrice = penceToBaseUnits(unitPence, token)
  const cap = penceToBaseUnits(capPence, token)
  if (cap < unitPrice) throw new RangeError('capPence must cover at least one unit')
  const tgbp = token.network === 'mainnet' ? 'tGBP' : 'test tGBP'
  const mppx = Mppx.create({
    methods: [
      session({
        cap,
        currency: token.address,
        decimals: token.decimals,
        network: token.cluster,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        // Pull mode with vouchers the buyer signs; the seller submits the open transaction.
        modes: ['pull'],
        pullVoucherStrategy: 'clientVoucher',
        openTxSubmitter: 'server',
        operator: seller.address,
        paymentChannelPayerSigner: seller,
        recipient: seller.address,
        signer: seller,
        // The session method enforces only the step between vouchers; `perDelivery` is a hint.
        minVoucherDelta: unitPrice,
        pricing: { perDelivery: unitPrice },
        rpc: rpc as never,
        ...(rpcUrl === undefined ? {} : { rpcUrl }),
        ...(store === undefined ? {} : { store }),
      }),
    ],
    secretKey,
  })
  const pay = mppx.session({ description: `A stream of data at ${unitPence}p of ${tgbp} a unit` })

  /**
   * Per channel: the highest total served, and the totals being verified now. The check
   * and the reservation run with no await between them, so two requests cannot both
   * pass the check with the same voucher.
   */
  const channels = new Map<string, { served: bigint; units: number; pending: Set<bigint> }>()

  async function refuse(req: ExpressRequest, res: ExpressResponse, reason: string) {
    const fresh = await pay(toFetchRequest(req, false))
    res.status(402)
    if (fresh.status === 402) {
      const challenge = fresh.challenge.headers.get('www-authenticate')
      if (challenge !== null) res.setHeader('WWW-Authenticate', challenge)
    }
    res.setHeader('Cache-Control', 'no-store')
    res.json({ error: reason })
  }

  async function handle(req: ExpressRequest, res: ExpressResponse): Promise<void> {
    const credential = readCredential(req.get('authorization'))
    const action = credential?.action
    let voucher: { channel: string; total: bigint } | undefined
    if (action === 'voucher') {
      voucher = readVoucher(credential?.payload)
      if (voucher === undefined) {
        await refuse(req, res, VOUCHER_NOT_RISING)
        return
      }
      const state = channels.get(voucher.channel) ?? {
        served: 0n,
        units: 0,
        pending: new Set<bigint>(),
      }
      const floor = [...state.pending].reduce((a, b) => (b > a ? b : a), state.served)
      if (voucher.total < floor + unitPrice) {
        const replayed = voucher.total === state.served || state.pending.has(voucher.total)
        await refuse(req, res, replayed ? VOUCHER_REPLAYED : VOUCHER_NOT_RISING)
        return
      }
      state.pending.add(voucher.total)
      channels.set(voucher.channel, state)
    }

    let result: Awaited<ReturnType<typeof pay>>
    try {
      result = await pay(toFetchRequest(req, true))
    } finally {
      if (voucher) channels.get(voucher.channel)?.pending.delete(voucher.total)
    }
    if (result.status === 402) {
      // The session method reports a credential it could not verify as an internal error
      // (500). For an open or a voucher that is a refused payment, so it gets a 402.
      if (result.challenge.status === 500 && (action === 'open' || action === 'voucher')) {
        await refuse(req, res, PAYMENT_NOT_VERIFIED)
        return
      }
      await sendFetchResponse(res, result.challenge)
      return
    }

    let body: Record<string, unknown>
    if (voucher) {
      const state = channels.get(voucher.channel)
      if (state === undefined) throw new Error('a served voucher lost its channel state')
      if (voucher.total > state.served) state.served = voucher.total
      state.units += 1
      body = {
        unit: state.units,
        paidWith: `${unitPence}p of ${tgbp}, ${formatAmount(voucher.total, token.decimals)} tGBP in all`,
      }
    } else {
      const channel = credential?.channel
      body =
        action === 'close' ? { session: channel, closed: true } : { session: channel, opened: true }
    }
    const response = result.withReceipt(Response.json(body))
    response.headers.set('Cache-Control', 'private')
    await sendFetchResponse(res, response)
  }

  return (req, res, next) => {
    handle(req, res).catch(next)
  }
}

/** The action and channel an `Authorization: Payment` credential carries, or undefined. */
function readCredential(
  authorization: string | undefined,
): { action: unknown; channel: string | undefined; payload: Record<string, unknown> } | undefined {
  if (authorization === undefined || !/^payment\s/i.test(authorization)) return undefined
  try {
    const { payload } = Credential.deserialize(authorization) as {
      payload: Record<string, unknown>
    }
    const voucher = payload.voucher as { data?: { channelId?: unknown } } | undefined
    const channel = payload.channelId ?? voucher?.data?.channelId
    return {
      action: payload.action,
      channel: typeof channel === 'string' ? channel : undefined,
      payload,
    }
  } catch {
    // Malformed: the session method refuses it with its own 402.
    return undefined
  }
}

/** A voucher's channel and running total, or undefined when either is malformed. */
function readVoucher(
  payload: Record<string, unknown> | undefined,
): { channel: string; total: bigint } | undefined {
  const data = (payload?.voucher as { data?: { channelId?: unknown; cumulativeAmount?: unknown } })
    ?.data
  const channel = data?.channelId
  const total = data?.cumulativeAmount
  if (typeof channel !== 'string' || typeof total !== 'string' || !/^\d{1,20}$/.test(total)) {
    return undefined
  }
  return { channel, total: BigInt(total) }
}

/** The Express request as a fetch Request, with or without its credential. */
function toFetchRequest(req: ExpressRequest, withCredential: boolean): globalThis.Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (!withCredential && name === 'authorization') continue
    if (typeof value === 'string') headers.set(name, value)
    else if (Array.isArray(value)) for (const one of value) headers.append(name, one)
  }
  const url = `${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl}`
  return new globalThis.Request(url, { method: req.method, headers })
}

async function sendFetchResponse(
  res: ExpressResponse,
  response: globalThis.Response,
): Promise<void> {
  res.status(response.status)
  response.headers.forEach((value, name) => {
    res.append(name, value)
  })
  res.send(Buffer.from(await response.arrayBuffer()))
}
