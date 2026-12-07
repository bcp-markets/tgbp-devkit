/**
 * MPP (Machine Payments Protocol) streaming sessions in tGBP on Solana: the
 * buyer escrows a deposit in a payment channel once, then pays each unit of a
 * metered resource with an off-chain voucher, a signed running total. Closing
 * settles the last voucher and returns the rest of the deposit. The open and
 * the close are the only two on-chain transactions, and the seller pays both
 * fees, so the buyer needs test tGBP but no SOL.
 *
 * It needs the `@solana/kit`, `@solana/mpp` and `mppx` packages, and loads
 * them when a session opens.
 */
import type { TransactionSigner } from '@solana/kit'
import type {
  SessionAction,
  SolanaSessionChallenge,
  ActiveSession as SolanaSessionState,
} from '@solana/mpp/client'

import type { SpendGuard } from '../agent/guard.js'
import { formatAmount } from '../amount.js'
import { readCapped } from '../body.js'
import { TgbpKitError } from '../errors.js'
import type { SolanaTokenDeployment } from '../registry/index.js'
import { isSolanaAddress } from '../x402/address.js'
import { penceToBaseUnits, TGBP_SOLANA_DEVNET } from '../x402/token.js'

export { TGBP_SOLANA_DEVNET } from '../x402/token.js'

export interface TgbpSolanaSessionOptions {
  /** The metered resource. Each `next()` pays for one request to it. Redirects are refused. */
  url: string | URL
  /** The payer. It holds the deposit in tGBP and signs the open transaction; it needs no SOL. */
  signer: TransactionSigner
  /**
   * The spend guard that must allow the whole deposit before anything is signed. Its policy
   * must allow the `x402` action, the token's chain, the seller, and the URL as a service.
   */
  guard: SpendGuard
  /** The most the session may spend, in whole pence. The whole of it is escrowed on open. */
  depositPence: number | bigint
  /** Why the agent is paying. The spend ledger records it. */
  reason: string
  /** Defaults to tGBP on Solana devnet. */
  token?: SolanaTokenDeployment
  /**
   * Fetches a blockhash for the open transaction when the challenge carries none.
   * Defaults to the cluster's public RPC.
   */
  rpcUrl?: string
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
  /** Cancels the open, and every later call. */
  signal?: AbortSignal
}

export interface TgbpSolanaSessionClose {
  /** The close transaction's signature: it settles the last voucher and returns the rest. */
  signature: string
  /** What the session spent, in tGBP base units: the total of the last voucher signed. */
  spent: bigint
  /** What the close returns to the payer, in base units: the deposit less `spent`. */
  refunded: bigint
  /** Why the spend ledger could not record the close. The session still closed. */
  ledgerError?: string
}

export interface TgbpSolanaSession {
  /** The payment channel's address, which names the session. */
  readonly channelId: string
  /** The escrowed deposit, in tGBP base units. */
  readonly deposit: bigint
  /** The price of one unit, in base units, as the seller's challenge set it. */
  readonly unitPrice: bigint
  /** The seller, who receives each voucher. */
  readonly payee: string
  /** The total signed so far, in base units. It counts a voucher the seller refused. */
  readonly spent: bigint
  /** The open transaction's signature, as the seller's receipt reports it. */
  readonly openSignature: string
  /**
   * Pays for one unit: signs a voucher for the running total plus `unitPrice` and sends
   * the request with it. Throws `PAYMENT_OVER_LIMIT`, and signs nothing, when that total
   * would pass the deposit. A 402 with a fresh challenge gets the same voucher once more;
   * a second 402 throws `PAYMENT_REFUSED`. Calls run one at a time, in order.
   */
  next(init?: RequestInit): Promise<Response>
  /**
   * Closes the session: the seller settles the last voucher and returns the rest of the
   * deposit in one transaction. Then the spend ledger records what the session spent.
   */
  close(): Promise<TgbpSolanaSessionClose>
}

/** The most of a refusal's body an error carries, in characters. */
const MAX_DETAIL_LENGTH = 500

/**
 * Opens an MPP session on Solana and returns it.
 *
 * It asks `url` for its terms and takes the seller's Solana `session`
 * challenge only when it is for the token's mint, decimals and cluster, in
 * pull mode with vouchers the client signs, and names a unit price
 * (`minVoucherDelta`); otherwise it throws `PAYMENT_NOT_OFFERED`. A deposit
 * above the challenge's `cap` throws `PAYMENT_OVER_LIMIT`.
 *
 * The spend guard authorizes the whole deposit once, before anything is
 * signed, as one x402 payment that names the session. It stays counted in
 * full: the ledger may overstate what a session spent, never understate it.
 * A seller that refuses the open throws `PAYMENT_REFUSED`, with its status
 * and its answer in `details`.
 */
export async function openTgbpSolanaSession({
  url: target,
  signer,
  guard,
  depositPence,
  reason,
  token = TGBP_SOLANA_DEVNET,
  rpcUrl,
  fetch: fetchFn = globalThis.fetch,
  signal,
}: TgbpSolanaSessionOptions): Promise<TgbpSolanaSession> {
  if (!isSolanaAddress(signer?.address)) {
    throw new Error('Pass a Solana `signer`: a TransactionSigner from @solana/kit')
  }
  if (typeof guard?.authorize !== 'function' || typeof guard.recordSessionClose !== 'function') {
    throw new Error('Pass a spend guard: `guard: createSpendGuard({ policy, ledgerPath })`')
  }
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new RangeError('Pass a reason; the spend ledger records it')
  }
  const url = new URL(target).href
  const deposit = penceToBaseUnits(depositPence, token)
  signal?.throwIfAborted()
  const { mpp, kit, Receipt } = await loadMpp()

  const send = (authorization: string | undefined, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (authorization !== undefined) headers.set('Authorization', authorization)
    return fetchFn(url, { ...init, headers, redirect: 'error', signal: init?.signal ?? signal })
  }

  const first = await send(undefined)
  if (first.status !== 402) {
    await first.body?.cancel()
    throw new TgbpKitError('PAYMENT_NOT_OFFERED', `${url} answered ${first.status}, not 402`, {
      details: { url, status: first.status },
    })
  }
  let challenge = pickChallenge(mpp, first, token, url)
  await first.body?.cancel()
  const { request } = challenge
  const price = baseUnits(request.minVoucherDelta)
  if (price === undefined || price === 0n) {
    throw notOffered(url, 'its session challenge names no unit price (minVoucherDelta)')
  }
  const unitPrice: bigint = price
  const cap = baseUnits(request.cap)
  if (cap === undefined) throw notOffered(url, 'its session challenge has no valid cap')
  if (deposit > cap) {
    throw new TgbpKitError(
      'PAYMENT_OVER_LIMIT',
      `a deposit of ${deposit} tGBP base units is above ${url}'s session cap of ${cap}`,
      { details: { url, deposit, cap } },
    )
  }
  if (deposit < unitPrice) {
    throw new RangeError(`a deposit of ${deposit} base units buys no unit at ${unitPrice}`)
  }
  const payee = request.recipient
  if (!isSolanaAddress(payee)) throw notOffered(url, `its recipient ${payee} is not an address`)
  if (request.recentSlot === undefined) {
    throw notOffered(url, 'its session challenge carries no recent slot to open the channel at')
  }

  // The channel id must be known before the guard is asked, so derive it from fixed seeds
  // and build the open transaction from the same ones.
  const sessionSigner = await kit.generateKeyPairSigner()
  const salt = randomU64()
  const openSlot = request.recentSlot
  const derived = await mpp.derivePaymentChannelOpen({
    authorizedSigner: sessionSigner.address,
    deposit,
    openSlot,
    payer: signer.address,
    request,
    salt,
  })
  const ledgerUrl = withoutQuery(url)
  await guard.authorize(
    {
      action: 'x402',
      chain: token.chain,
      destination: payee,
      amount: formatAmount(deposit, token.decimals),
      url: ledgerUrl,
      reason,
      session: derived.channelId,
    },
    signal,
  )

  const opener = mpp.createPaymentChannelSessionOpener({
    deposit,
    openSlot,
    salt,
    sessionSigner,
    signer,
    ...(rpcUrl === undefined ? {} : { rpcUrl }),
  })
  const opened = await opener({ challenge, input: url, response: first } as never)
  const active: SolanaSessionState = opened.session
  if (active.channelId !== derived.channelId) {
    throw new Error(
      `the open transaction is for channel ${active.channelId}, not the authorized ${derived.channelId}`,
    )
  }
  const openResponse = await send(
    mpp.serializeSessionCredential({ challenge, payload: opened.payload }),
  )
  if (!openResponse.ok) throw await refused(openResponse, url, 'the open', active.channelId)
  const openSignature = receiptReference(Receipt, openResponse) ?? ''
  await openResponse.body?.cancel()

  let spent = 0n
  let closed = false
  // One call at a time, so two calls never sign vouchers for the same total.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  /** Sends `payload`, and once more with a fresh challenge when the seller answers 402 with one. */
  async function sendAction(payload: SessionAction, init?: RequestInit): Promise<Response> {
    const response = await send(mpp.serializeSessionCredential({ challenge, payload }), init)
    if (response.status !== 402) return response
    let fresh: SolanaSessionChallenge | undefined
    try {
      fresh = pickChallenge(mpp, response, token, url)
    } catch {
      return response
    }
    await response.body?.cancel()
    challenge = fresh
    return send(mpp.serializeSessionCredential({ challenge, payload }), init)
  }

  async function payOne(init?: RequestInit): Promise<Response> {
    signal?.throwIfAborted()
    init?.signal?.throwIfAborted()
    if (closed) throw new Error(`session ${active.channelId} is closed`)
    if (spent + unitPrice > deposit) {
      throw new TgbpKitError(
        'PAYMENT_OVER_LIMIT',
        `one more unit would take session ${active.channelId} to ${spent + unitPrice} base units, above its deposit of ${deposit}`,
        { details: { url, session: active.channelId, spent, unitPrice, deposit } },
      )
    }
    const payload = await active.voucherAction(unitPrice)
    // Counted once signed, whatever the seller answers: the spend may overstate, never understate.
    spent = active.cumulative
    const response = await sendAction(payload, init)
    if (response.status === 402) throw await refused(response, url, 'a voucher', active.channelId)
    return response
  }

  async function closeSession(): Promise<TgbpSolanaSessionClose> {
    signal?.throwIfAborted()
    if (closed) throw new Error(`session ${active.channelId} is closed`)
    const response = await sendAction(await active.closeAction())
    if (!response.ok) throw await refused(response, url, 'the close', active.channelId)
    const signature = receiptReference(Receipt, response)
    await response.body?.cancel()
    if (signature === undefined) {
      throw new TgbpKitError(
        'PAYMENT_UNCONFIRMED',
        `${url} closed session ${active.channelId} but sent no receipt naming the close transaction`,
        { details: { url, session: active.channelId, spent } },
      )
    }
    closed = true
    const result: TgbpSolanaSessionClose = { signature, spent, refunded: deposit - spent }
    try {
      await guard.recordSessionClose({
        chain: token.chain,
        destination: payee,
        url: ledgerUrl,
        session: active.channelId,
        spent: formatAmount(spent, token.decimals),
      })
    } catch (error) {
      // The session closed on chain: report it, or the caller would not know.
      result.ledgerError = error instanceof Error ? error.message : String(error)
    }
    return result
  }

  return {
    channelId: active.channelId,
    deposit,
    unitPrice,
    payee,
    get spent() {
      return spent
    },
    openSignature,
    next: (init) => serial(() => payOne(init)),
    close: () => serial(closeSession),
  }
}

type MppClient = typeof import('@solana/mpp/client')

/** `@solana/kit`, `@solana/mpp` and `mppx` are optional peers, so they load when a session opens. */
async function loadMpp(): Promise<{
  mpp: MppClient
  kit: typeof import('@solana/kit')
  Receipt: typeof import('mppx')['Receipt']
}> {
  try {
    const [mpp, kit, mppx] = await Promise.all([
      import('@solana/mpp/client'),
      import('@solana/kit'),
      import('mppx'),
    ])
    return { mpp, kit, Receipt: mppx.Receipt }
  } catch (cause) {
    const missing =
      (cause as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND' &&
      /Cannot find package '(@solana\/kit|@solana\/mpp|mppx)'/.test(
        String((cause as { message?: unknown }).message),
      )
    if (!missing) throw cause
    throw new Error(
      'MPP sessions on Solana need @solana/kit, @solana/mpp and mppx; install them and restart the process',
      { cause },
    )
  }
}

/**
 * The seller's Solana `session` challenge for `token`, or `PAYMENT_NOT_OFFERED`: it must
 * be for the token's mint, decimals and cluster, in pull mode with client-signed vouchers.
 */
function pickChallenge(
  mpp: MppClient,
  response: Response,
  token: SolanaTokenDeployment,
  url: string,
): SolanaSessionChallenge {
  let challenge: SolanaSessionChallenge | undefined
  try {
    challenge = mpp.selectSolanaSessionChallengeFromResponse(response, {
      currency: token.address,
      network: token.cluster,
      mode: 'pull',
    })
  } catch (cause) {
    throw notOffered(url, 'its session challenge is malformed', cause)
  }
  if (challenge === undefined) {
    throw notOffered(url, `it offers no MPP session in tGBP on Solana ${token.cluster}`)
  }
  const { request } = challenge
  if (request.currency !== token.address) {
    throw notOffered(url, `its session is in ${request.currency}, not tGBP (${token.address})`)
  }
  if (request.decimals !== token.decimals) {
    throw notOffered(url, `its session counts ${request.decimals} decimals, not ${token.decimals}`)
  }
  if (cluster(request.network) !== cluster(token.cluster)) {
    throw notOffered(url, `its session is on ${request.network}, not ${token.cluster}`)
  }
  if (!request.modes?.includes('pull') || request.pullVoucherStrategy !== 'clientVoucher') {
    throw notOffered(url, 'its session does not take vouchers the client signs')
  }
  return challenge
}

/** Solana's mainnet goes by two names. */
function cluster(network: string | undefined): string {
  const name = (network ?? 'mainnet').toLowerCase()
  return name === 'mainnet-beta' ? 'mainnet' : name
}

function notOffered(url: string, why: string, cause?: unknown): TgbpKitError {
  return new TgbpKitError('PAYMENT_NOT_OFFERED', `${url} cannot be paid in a session: ${why}`, {
    cause,
    details: { url },
  })
}

async function refused(
  response: Response,
  url: string,
  what: string,
  session: string,
): Promise<TgbpKitError> {
  const { text: body } = await readCapped(response, MAX_DETAIL_LENGTH).catch(() => ({ text: '' }))
  return new TgbpKitError(
    'PAYMENT_REFUSED',
    `${url} refused ${what} of session ${session} with ${response.status}`,
    {
      details: { url, session, status: response.status, body },
    },
  )
}

/** A `Payment-Receipt` header's `reference`, or undefined when there is none or it is malformed. */
function receiptReference(
  Receipt: typeof import('mppx')['Receipt'],
  response: Response,
): string | undefined {
  const header = response.headers.get('payment-receipt')
  if (header === null) return undefined
  try {
    const { reference } = Receipt.deserialize(header)
    return typeof reference === 'string' && reference !== '' ? reference : undefined
  } catch {
    return undefined
  }
}

/** A base-unit amount from a challenge, or undefined when it is not a whole number. */
function baseUnits(value: unknown): bigint | undefined {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? BigInt(value) : undefined
}

/** The URL as the ledger records it: credentials, query and fragment may carry secrets. */
function withoutQuery(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

function randomU64(): bigint {
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  return new DataView(bytes.buffer).getBigUint64(0, true)
}
