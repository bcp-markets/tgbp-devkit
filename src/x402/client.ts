import { x402Client, x402HTTPClient } from '@x402/core/client'
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types'
import { type ClientEvmSigner, PERMIT2_ADDRESS } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { UptoEvmScheme } from '@x402/evm/upto/client'
import {
  type Address,
  getAddress,
  isAddress,
  type PublicClient,
  type WalletClient,
  zeroAddress,
} from 'viem'

import type { SpendGuard } from '../agent/guard.js'
import type { LedgerEntry } from '../agent/ledger.js'
import { matchService, type X402Service } from '../agent/policy.js'
import {
  type OutcomeFields,
  type ReceiptAuthority,
  type ReceiptLedger,
  type ReceiptRecord,
  spendPolicyHash,
} from '../agent/receipts.js'
import { formatAmount } from '../amount.js'
import { readCapped } from '../body.js'
import { isTgbpKitError, TgbpKitError } from '../errors.js'
import { tgbpAbi } from '../evm/abi.js'
import { assertCanTransfer } from '../evm/checks.js'
import type { EvmTokenDeployment } from '../registry/index.js'
import {
  MAX_PAYMENT_WINDOW_SECONDS,
  PAYMENT_ALREADY_SETTLED,
  penceToBaseUnits,
  SETTLEMENT_PENDING,
  SETTLEMENT_RETRY_AFTER_SECONDS,
  TGBP_BASE_SEPOLIA,
  TGBP_EIP712_DOMAIN,
  x402Network,
} from './token.js'

export {
  MAX_PAYMENT_WINDOW_SECONDS,
  penceToBaseUnits,
  TGBP_BASE_SEPOLIA,
  x402Network,
} from './token.js'

export interface TgbpPaymentFetchOptions {
  /** Reads pause and ban state, balances, the Permit2 allowance and the permit nonce. */
  publicClient: PublicClient
  /** Signs the payment. Must carry an account: `createWalletClient({ account, ... })`. */
  walletClient: WalletClient
  /** The most the client pays for one request, in whole pence. */
  maxPencePerRequest: number | bigint
  /**
   * The spend guard every payment must pass before it is signed. Its policy
   * must allow the `x402` action, the token's chain and the payee, and its
   * daily cap counts x402 payments with every other action it guards.
   */
  guard: SpendGuard
  /**
   * Where to write a signed receipt for every payment the guard decides, and
   * the outcome of each one it allows. Without it, no receipts are written.
   */
  receipts?: ReceiptLedger
  /** Defaults to tGBP on Base Sepolia. */
  token?: EvmTokenDeployment
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

export interface TgbpPaymentContext {
  /**
   * Why the agent is paying, at most `MAX_REASON_LENGTH` characters. The spend
   * ledger records it. Every call needs one.
   */
  reason: string
  /** Lowers `maxPencePerRequest` for this call only, in whole pence. */
  maxPence?: number | bigint
}

export interface TgbpPaidResponse {
  response: Response
  /**
   * The settlement the server reported, when the client paid. `transaction`
   * is the on-chain transaction hash. The facilitator reported it: read the
   * receipt before treating the payment as final. Undefined when the route
   * was free.
   */
  settlement?: SettleResponse
  /**
   * The price paid, in tGBP base units. Under the upto scheme, the amount the
   * settlement reports, or the signed maximum when it reports none. Undefined
   * when the route was free.
   */
  amount?: bigint
  /**
   * The most the payment could charge, in tGBP base units: the price under
   * the exact scheme, the signed maximum under upto. Undefined when the route
   * was free.
   */
  maximum?: bigint
  /** Who was paid. Undefined when the route was free. */
  payTo?: Address
  /** The payment's signed receipt, when the fetch has a receipt ledger and the client paid. */
  receipt?: TgbpPaymentReceipt
}

/** Where to find a payment's records in the receipt ledger. */
export interface TgbpPaymentReceipt {
  /** The receipt's id. */
  id: string
  /** The receipt's Ed25519 signature, base64url. */
  sig: string
  /** The `settled` outcome record's signature. Undefined when `outcomeError` is set. */
  outcomeSig?: string
  /** Why the outcome could not be recorded. The payment still settled. */
  outcomeError?: string
}

/**
 * Returns a `fetch` that pays x402 routes in tGBP. On a 402 it picks the
 * server's tGBP offer, checks it, signs a Permit2 transfer, and sends the
 * request again with the payment. It takes the exact scheme, which charges
 * the price, and the upto scheme, which signs for a maximum and charges the
 * usage the server reports; the checks, limits and spend guard below all
 * treat an upto maximum as the price. When the server offers
 * `eip2612GasSponsoring`, it also signs an EIP-2612 permit for Permit2, and
 * the facilitator pays the gas, so the payer needs no ETH.
 *
 * The unpaid first request follows a redirect only to a URL on one of the
 * guard policy's x402 services. A redirect anywhere else throws
 * `SPEND_POLICY_DENIED` before any request reaches it. A browser fetch hides
 * a redirect's target, so there a redirect throws `PAYMENT_NOT_OFFERED`.
 *
 * Before signing it reads the token's pause state, the ban status of payer
 * and payee, and the payer's balance, and throws a `TgbpKitError` without
 * signing when one fails. These checks are best effort: the state can change
 * before the facilitator settles. It refuses a price above
 * `maxPencePerRequest` or the call's `payment.maxPence`, and an offer whose signature would stay valid longer
 * than `MAX_PAYMENT_WINDOW_SECONDS`.
 *
 * Last before signing, it asks `guard`, which refuses with
 * `SPEND_POLICY_DENIED` or records the payment in the spend ledger with its
 * URL (without credentials or query), price, payee and `payment.reason`. A
 * call with no reason throws `RangeError` before any request. A payment that
 * then fails stays counted, so the ledger may overstate the day's spend but
 * never understate it.
 *
 * A cancel before the paid request is sent throws the signal's reason, and
 * nothing leaves the process. The guard gets the signal too: a cancel while it
 * waits for the owner's approval stops the wait, records nothing, and frees
 * the queue below for the next call.
 *
 * A server whose settlement is still pending answers 503 with `Retry-After`
 * and `settlement_pending`. The client waits as told and resends the same
 * signed payment, never a new one, until the payment settles or reaches its
 * deadline. The last resend goes out at the deadline. A payment still pending
 * then throws `PAYMENT_UNCONFIRMED` with `details.transaction`, the hash the
 * server reported: check it on chain before paying again. Later calls on the
 * same function wait while it retries. A server that answers 402
 * `payment_already_settled` throws `PAYMENT_ALREADY_SETTLED`: the server
 * reports that the payment went through, but this call got no response for
 * it. Check the payer's balance, and do not pay for it again while it shows
 * the payment. A 402 for a payment that was pending, or that names its
 * transaction, throws `PAYMENT_UNCONFIRMED`, not `PAYMENT_REFUSED`.
 *
 * Once the paid request is sent, any outcome other than a reported settlement
 * throws `PAYMENT_REFUSED` or `PAYMENT_UNCONFIRMED`, a cancel included.
 * Neither proves the payment did not happen: the signature stays valid until
 * `details.deadline`. Retrying before then may pay twice, so check the payer's
 * balance or wait for the deadline first.
 *
 * One returned function makes one payment at a time; concurrent calls wait
 * their turn, because two payments signed at once would share a permit nonce.
 */
export function createTgbpPaymentFetch({
  publicClient,
  walletClient,
  maxPencePerRequest,
  token = TGBP_BASE_SEPOLIA,
  guard,
  receipts,
  fetch: fetchFn = globalThis.fetch,
}: TgbpPaymentFetchOptions): (
  input: string | URL | Request,
  init: RequestInit | undefined,
  payment: TgbpPaymentContext,
) => Promise<TgbpPaidResponse> {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  // The first request reads the policy's x402 services, so a guard without a policy fails here.
  if (typeof guard?.authorize !== 'function' || !guard.policy) {
    throw new Error('Pass a spend guard: `guard: createSpendGuard({ policy, ledgerPath })`')
  }
  const payer = account.address
  const network = x402Network(token)
  const limit = penceToBaseUnits(maxPencePerRequest, token)
  // The policy cannot change under a guard, so its hash is taken once.
  const policyHash = receipts ? spendPolicyHash(guard.policy) : ''

  const signer: ClientEvmSigner = {
    address: account.address,
    signTypedData: (message) => walletClient.signTypedData({ account, ...message } as never),
    // The permit needs the payer's token nonce and Permit2 allowance; without
    // readContract the x402 client silently skips the permit.
    readContract: (args) => publicClient.readContract(args as never),
  }
  // The explicit limit check below runs first and throws a TgbpKitError; the
  // library's own cap is a second guard on the same limit.
  const client = new x402Client()
    .register(network, new ExactEvmScheme(signer))
    .register(network, new UptoEvmScheme(signer))
    .setSpendControls({
      allowedAssets: [{ network, asset: token.address, maxAmountPerPayment: limit.toString() }],
    })
  const http = new x402HTTPClient(client)

  async function pay(
    input: string | URL | Request,
    init: RequestInit | undefined,
    payment: TgbpPaymentContext,
  ): Promise<TgbpPaidResponse> {
    // Before any request, so a forgotten reason never costs a round trip.
    if (typeof payment?.reason !== 'string' || payment.reason.trim() === '') {
      throw new RangeError('Pass { reason } as the third argument; the spend ledger records it')
    }
    const callLimit =
      payment.maxPence === undefined
        ? limit
        : minBigInt(limit, penceToBaseUnits(payment.maxPence, token))
    const request = new Request(input, init)
    const first = await sendFirst(request, fetchFn, guard.policy.x402?.services ?? [])
    if (first.response.status !== 402) return { response: first.response }

    const { url, paymentRequired, offer } = await readTerms(
      first.response,
      request.url,
      first.url,
      http,
      token,
      network,
    )
    const amount = BigInt(offer.amount)
    if (amount > callLimit) {
      throw new TgbpKitError(
        'PAYMENT_OVER_LIMIT',
        `${url} asks ${amount} tGBP base units, above the limit of ${callLimit}`,
        { details: { url, amount, limit: callLimit } },
      )
    }
    const payTo = getAddress(offer.payTo)
    await assertCanTransfer(publicClient, token, payer, payTo, amount)
    if (paymentRequired.extensions?.eip2612GasSponsoring === undefined) {
      // Without the extension no permit is signed, so Permit2 must already hold an allowance.
      const allowance = await publicClient.readContract({
        address: token.address,
        abi: tgbpAbi,
        functionName: 'allowance',
        args: [payer, PERMIT2_ADDRESS],
      })
      if (allowance < amount) {
        throw new TgbpKitError(
          'PAYMENT_NOT_OFFERED',
          `${url} offers no gas sponsoring, and the payer has not approved Permit2 for tGBP`,
          { details: { url, allowance, amount } },
        )
      }
    }

    // A caller that gave up during the checks gets nothing signed and no ledger entry.
    request.signal.throwIfAborted()
    const decision = {
      agent: `${network}:${payer}`,
      payee: { id: payTo },
      asset: token.address,
      network,
      payment_amount: {
        amount: formatAmount(amount, token.decimals - 2),
        currency: 'GBP' as const,
      },
      url: ledgerUrl(url),
      reason: payment.reason,
    }
    if (receipts) {
      try {
        // Before the guard, so a ledger that cannot take a receipt spends nothing from the caps.
        await receipts.ready()
      } catch (cause) {
        throw receiptsDenied(receipts, decision.url, 'nothing was reserved or signed', cause)
      }
    }
    let entry: LedgerEntry | undefined
    try {
      // Last, so the ledger never records a payment that the checks above refused.
      entry = await guard.authorize(
        {
          action: 'x402',
          chain: token.chain,
          destination: payTo,
          amount: formatAmount(amount, token.decimals),
          url: decision.url,
          reason: payment.reason,
        },
        request.signal,
      )
    } catch (error) {
      // A refusal is a decision, so it gets a receipt. A cancel or a malformed request is not.
      if (receipts && isTgbpKitError(error, 'SPEND_POLICY_DENIED')) {
        const rule = error.details.rule
        await receipts
          .recordReceipt({
            ...decision,
            authority: authority(policyHash, typeof rule === 'string' ? rule : 'unknown'),
            outcome: 'refused',
          })
          .then(
            (receipt) => annotate(error, { receipt: { id: receipt.id, sig: receipt.sig } }),
            (cause) => annotate(error, { receiptError: errorMessage(cause) }),
          )
      }
      throw error
    }
    let receipt: ReceiptRecord | undefined
    if (receipts) {
      try {
        receipt = await receipts.recordReceipt({
          ...decision,
          // A custom guard that returns no entry cannot say whether the owner approved it.
          authority: authority(
            policyHash,
            entry === undefined ? 'unknown' : entry.firstPayment ? 'firstPayment' : 'services',
          ),
          outcome: 'authorized',
        })
      } catch (cause) {
        // Nothing is signed without a receipt. The guard's entry stays: the ledger may overstate.
        throw receiptsDenied(receipts, decision.url, 'the payment was not signed', cause)
      }
    }

    let paid: TgbpPaidResponse
    try {
      paid = await send(request, first, url, paymentRequired, offer, amount, payTo)
    } catch (error) {
      if (receipts && receipt) {
        // A failure to record the outcome must not hide why the payment failed.
        await receipts.recordOutcome(failedOutcome(receipt.id, error, request.signal)).then(
          (outcome) =>
            annotate(error, {
              receipt: { id: receipt.id, sig: receipt.sig, outcomeSig: outcome.sig },
            }),
          (cause) =>
            annotate(error, {
              receipt: { id: receipt.id, sig: receipt.sig },
              receiptError: errorMessage(cause),
            }),
        )
      }
      throw error
    }
    if (!receipts || !receipt) return paid
    try {
      const outcome = await receipts.recordOutcome({
        receipt: receipt.id,
        outcome: 'settled',
        ...(paid.settlement ? { transaction_id: paid.settlement.transaction } : {}),
        // Under upto the receipt holds the signed maximum; this is what the server reported charging.
        ...(offer.scheme === 'upto' &&
        paid.settlement?.amount !== undefined &&
        paid.amount !== undefined
          ? {
              settled_amount: {
                amount: formatAmount(paid.amount, token.decimals - 2),
                currency: 'GBP' as const,
              },
            }
          : {}),
      })
      return { ...paid, receipt: { id: receipt.id, sig: receipt.sig, outcomeSig: outcome.sig } }
    } catch (cause) {
      // The payment settled: report it, or the caller would pay again.
      return {
        ...paid,
        receipt: { id: receipt.id, sig: receipt.sig, outcomeError: errorMessage(cause) },
      }
    }
  }

  /** Signs the payment and sends the priced request with it. */
  async function send(
    request: Request,
    first: FirstAnswer,
    url: string,
    paymentRequired: PaymentRequired,
    offer: PaymentRequirements,
    amount: bigint,
    payTo: Address,
  ): Promise<TgbpPaidResponse> {
    // A cancel after the guard recorded the payment signs nothing, and the entry stays: the ledger
    // may overstate, never understate.
    request.signal.throwIfAborted()

    const payload = await http.createPaymentPayload({ ...paymentRequired, accepts: [offer] })
    const signed = {
      url,
      payer: payer,
      payTo,
      amount,
      network,
      // The window is the most the signature can live, so it bounds an unreadable deadline.
      deadline: signedDeadline(payload) ?? Math.floor(Date.now() / 1000) + offer.maxTimeoutSeconds,
    }

    // Encoded once: every retry of a pending settlement resends these exact headers, never a new signature.
    const paymentHeaders = http.encodePaymentSignatureHeader(payload)
    // The last settlement transaction the server named while the payment was pending, or ''.
    let transaction = ''
    const sendPaid = async (): Promise<Response> => {
      // The request the server priced: a redirect may have changed its method, body and headers.
      const paid = new Request(url, {
        method: first.method,
        headers: first.headers,
        body: first.body,
        // A redirect would carry the signed payment to wherever it points.
        redirect: 'error',
        // An abort once the paid request is sent surfaces as PAYMENT_UNCONFIRMED.
        signal: request.signal,
      })
      for (const [name, value] of Object.entries(paymentHeaders)) paid.headers.set(name, value)
      try {
        return await fetchFn(paid)
      } catch (cause) {
        throw unconfirmed(
          `the paid request to ${url} failed`,
          withTransaction(signed, transaction),
          cause,
        )
      }
    }

    // A signature that never leaves the process pays nothing, even through a fetch that ignores the signal.
    request.signal.throwIfAborted()
    let response = await sendPaid()
    // Set once the server reports this payment pending: from then on it may land, whatever comes next.
    let pending = false
    // While the server reports the settlement pending, wait as told and send the same payment again.
    for (;;) {
      const pendingAnswer = readPending(response, http)
      if (pendingAnswer === undefined) break
      pending = true
      transaction = pendingAnswer.transaction || transaction
      // Permit2 refuses the transfer after the deadline, so the last resend goes out at the deadline.
      const left = signed.deadline - Date.now() / 1000
      if (left < 1) {
        throw unconfirmed(
          `${url} still reports the payment settling at its deadline`,
          { ...withTransaction(signed, transaction), reason: SETTLEMENT_PENDING, response },
          undefined,
        )
      }
      const wait = Math.min(retryAfterSeconds(response.headers.get('Retry-After')), left)
      // The response carries nothing the client uses, so a failure to cancel it changes nothing.
      await response.body?.cancel().catch(() => undefined)
      try {
        await sleep(wait * 1000, request.signal)
      } catch (cause) {
        throw unconfirmed(
          `the wait to resend a pending payment to ${url} was cancelled`,
          withTransaction(signed, transaction),
          cause,
        )
      }
      response = await sendPaid()
    }

    if (response.status === 402) {
      let reason: string | undefined
      let cause: unknown
      try {
        reason = http.getPaymentRequiredResponse(
          (name) => response.headers.get(name),
          await readJson(response),
        ).error
      } catch (error) {
        cause = error
      }
      // A settlement the facilitator rejected comes back as a 402 carrying a failed PAYMENT-RESPONSE.
      let refusal: SettleResponse | undefined
      try {
        refusal = http.getPaymentSettleResponse((name) => response.headers.get(name))
      } catch {
        // No settlement header; `cause` keeps the first parse error.
      }
      if (typeof reason !== 'string') reason = refusal?.errorReason
      transaction = transactionHash(refusal?.transaction) || transaction
      if (reason === PAYMENT_ALREADY_SETTLED) {
        throw new TgbpKitError(
          'PAYMENT_ALREADY_SETTLED',
          `${url} reports this payment already settled and bought a response this call did not receive; check the payer's balance, and do not pay for it again while it shows the payment`,
          { cause, details: { ...withTransaction(signed, transaction), reason, response } },
        )
      }
      // A refusal of a payment that was pending, or one that names its transaction, does not prove nothing moved.
      if (pending || reason === SETTLEMENT_PENDING || transaction !== '') {
        throw unconfirmed(
          `${url} answered 402 (${clip(reason) ?? 'no reason given'}) for a payment that may still land`,
          { ...withTransaction(signed, transaction), reason: clip(reason), response },
          cause,
        )
      }
      throw new TgbpKitError(
        'PAYMENT_REFUSED',
        `${url} refused the tGBP payment: ${clip(reason) ?? 'no reason given'}`,
        { cause, details: { ...signed, reason: clip(reason), response } },
      )
    }
    // Every outcome from here names the transaction the server reported while the payment was pending.
    const sent = withTransaction(signed, transaction)
    if (!response.headers.has('PAYMENT-RESPONSE') && !response.headers.has('X-PAYMENT-RESPONSE')) {
      throw unconfirmed(
        `${url} answered ${response.status} with no settlement`,
        { ...sent, response },
        undefined,
      )
    }
    let settlement: SettleResponse
    try {
      settlement = http.getPaymentSettleResponse((name) => response.headers.get(name))
    } catch (cause) {
      throw unconfirmed(
        `${url} sent a settlement the client cannot read`,
        { ...sent, response },
        cause,
      )
    }
    if (
      settlement.success !== true ||
      settlement.network !== network ||
      (settlement.payer !== undefined &&
        (!isAddress(settlement.payer) || getAddress(settlement.payer) !== payer))
    ) {
      throw unconfirmed(
        `${url} reported a settlement that does not match this payment`,
        { ...sent, response, settlement },
        undefined,
      )
    }
    let charged = amount
    if (offer.scheme === 'upto' && settlement.amount !== undefined) {
      if (typeof settlement.amount !== 'string' || !/^\d+$/.test(settlement.amount)) {
        throw unconfirmed(
          `${url} reported a settlement amount the client cannot read`,
          { ...sent, response, settlement },
          undefined,
        )
      }
      charged = BigInt(settlement.amount)
      if (charged > amount) {
        throw unconfirmed(
          `${url} reported charging ${charged}, above the signed maximum of ${amount}`,
          { ...sent, response, settlement },
          undefined,
        )
      }
    }
    return { response, settlement, amount: charged, maximum: amount, payTo }
  }

  let queue: Promise<unknown> = Promise.resolve()
  return (input, init, payment) => {
    const result = queue.then(() => pay(input, init, payment))
    // The queue only orders calls; each caller still sees its own rejection.
    queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

export interface TgbpPaymentQuoteOptions {
  /** Defaults to tGBP on Base Sepolia. */
  token?: EvmTokenDeployment
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/** What an x402 route asks for, from `quoteTgbpPayment`. */
export type TgbpPaymentQuote =
  | { free: true; url: string; status: number }
  | {
      free: false
      /** The URL that asked for payment. */
      url: string
      /** `exact` charges `amount`; `upto` charges what was used, at most `amount`. */
      scheme: 'exact' | 'upto'
      /** The price, or under upto the most a request can cost, in tGBP base units. */
      amount: bigint
      payTo: Address
      network: string
    }

/**
 * Reads the price of an x402 route without paying it: it sends the request
 * once, and on a 402 picks the server's tGBP offer by the same rules as
 * `createTgbpPaymentFetch`. It signs nothing and asks no spend guard. A route
 * that does not answer 402 is free; its response is discarded.
 */
export async function quoteTgbpPayment(
  input: string | URL | Request,
  init?: RequestInit,
  { token = TGBP_BASE_SEPOLIA, fetch: fetchFn = globalThis.fetch }: TgbpPaymentQuoteOptions = {},
): Promise<TgbpPaymentQuote> {
  const request = new Request(input, init)
  const first = await fetchFn(request)
  if (first.status !== 402) {
    await first.body?.cancel()
    return { free: true, url: first.url || request.url, status: first.status }
  }
  const network = x402Network(token)
  const http = new x402HTTPClient(new x402Client())
  const { url, offer } = await readTerms(
    first,
    request.url,
    first.url || request.url,
    http,
    token,
    network,
  )
  return {
    free: false,
    url,
    scheme: offer.scheme as 'exact' | 'upto',
    amount: BigInt(offer.amount),
    payTo: getAddress(offer.payTo),
    network,
  }
}

/** The statuses a fetch follows as redirects; it returns any other 3xx as it is. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** As many redirects as a fetch follows before it fails. */
const MAX_REDIRECTS = 20
/** The headers a fetch drops with the body when a redirect turns the request into a GET. */
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type']
/** The headers a fetch drops when a redirect changes origin. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization']

/** The last response of the unpaid first request, and the request that drew it. */
interface FirstAnswer {
  response: Response
  url: string
  method: string
  headers: Headers
  body: ArrayBuffer | null
}

/**
 * Sends the unpaid first request and follows a redirect only to a URL on one
 * of `services`, so a listed service that redirects cannot lead the client to
 * a host the policy does not list. Each hop is fetched with
 * `redirect: 'manual'` and rewritten as a fetch would rewrite it. It reads
 * `request`'s body.
 */
async function sendFirst(
  request: Request,
  fetchFn: typeof fetch,
  services: X402Service[],
): Promise<FirstAnswer> {
  let url = request.url
  let method = request.method
  let body = request.body === null ? null : await request.arrayBuffer()
  const headers = new Headers(request.headers)
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchFn(
      new Request(url, { method, headers, body, redirect: 'manual', signal: request.signal }),
    )
    if (response.type === 'error') {
      throw new TgbpKitError('PAYMENT_NOT_OFFERED', `the fetch of ${ledgerUrl(url)} failed`, {
        details: { url: ledgerUrl(url) },
      })
    }
    // A spec fetch reports a manual redirect as status 0 and hides its target; Node's reports the 3xx.
    if (response.type === 'opaqueredirect' || response.status === 0) {
      throw new TgbpKitError(
        'PAYMENT_NOT_OFFERED',
        `${ledgerUrl(url)} answered with a redirect whose target this fetch hides, so the client cannot check it against the x402 services`,
        { details: { url: ledgerUrl(url), status: response.status } },
      )
    }
    // A fetch that followed a redirect itself skipped the service check, so its answer is not used.
    if (response.redirected || (response.url !== '' && response.url !== withoutFragment(url))) {
      throw new TgbpKitError(
        'PAYMENT_NOT_OFFERED',
        `${ledgerUrl(url)} was answered from another URL: the fetch followed a redirect the client did not check`,
        { details: { url: ledgerUrl(url) } },
      )
    }
    const redirect = REDIRECT_STATUSES.has(response.status)
    // The caller's own redirect mode still holds: 'error' refuses a redirect and 'manual' returns it.
    if (redirect && request.redirect === 'error') {
      await response.body?.cancel().catch(() => undefined)
      throw new TypeError(`${ledgerUrl(url)} redirected, and the request sets redirect: 'error'`)
    }
    const location = response.headers.get('location')
    if (!redirect || request.redirect === 'manual' || location === null) {
      return { response, url, method, headers, body }
    }
    // The redirect's own body is discarded, so a failure to cancel it changes nothing.
    await response.body?.cancel().catch(() => undefined)

    let next: URL
    try {
      next = new URL(location, url)
    } catch {
      // No cause: the parse error quotes the location, which may carry secrets.
      throw new TgbpKitError(
        'PAYMENT_NOT_OFFERED',
        `${ledgerUrl(url)} redirected to a location that is not a URL`,
        { details: { url: ledgerUrl(url), status: response.status } },
      )
    }
    // Origin and path only, as the guard reports a URL: the query and credentials may carry secrets.
    const refused =
      next.protocol !== 'https:' && next.protocol !== 'http:'
        ? `a ${next.protocol} URL, which no x402 service can be`
        : next.username !== '' || next.password !== ''
          ? `${ledgerUrl(next.href)}, a URL carrying credentials`
          : matchService(services, next.href) === undefined
            ? `${ledgerUrl(next.href)}, which is not an approved x402 service`
            : undefined
    if (refused !== undefined) {
      const web = next.protocol === 'https:' || next.protocol === 'http:'
      throw new TgbpKitError(
        'SPEND_POLICY_DENIED',
        `Spend policy refused x402: ${ledgerUrl(url)} redirected to ${refused}`,
        {
          details: {
            action: 'x402',
            ...(web ? { url: ledgerUrl(next.href) } : { scheme: next.protocol }),
            redirectedFrom: ledgerUrl(url),
            rule: 'services',
          },
        },
      )
    }
    if (redirects === MAX_REDIRECTS) {
      throw new TgbpKitError(
        'PAYMENT_NOT_OFFERED',
        `${ledgerUrl(request.url)} redirected more than ${MAX_REDIRECTS} times`,
        { details: { url: ledgerUrl(request.url), redirectedTo: ledgerUrl(next.href) } },
      )
    }

    // The rewrites a fetch makes when it follows a redirect.
    if (
      ((response.status === 301 || response.status === 302) && method === 'POST') ||
      (response.status === 303 && method !== 'GET' && method !== 'HEAD')
    ) {
      method = 'GET'
      body = null
      for (const name of BODY_HEADERS) headers.delete(name)
    }
    if (next.origin !== new URL(url).origin) {
      for (const name of CREDENTIAL_HEADERS) headers.delete(name)
    }
    url = next.href
  }
}

/**
 * The x402 terms of `first`, the 402 that `url` answered to a request for
 * `called`, and the tGBP offer the client accepts.
 */
async function readTerms(
  first: Response,
  called: string,
  url: string,
  http: x402HTTPClient,
  token: EvmTokenDeployment,
  network: string,
): Promise<{ url: string; paymentRequired: PaymentRequired; offer: PaymentRequirements }> {
  if (new URL(url).origin !== new URL(called).origin) {
    throw new TgbpKitError(
      'PAYMENT_NOT_OFFERED',
      `${ledgerUrl(called)} redirected to ${ledgerUrl(url)}, which asked for payment; the client pays only the origin it called`,
      { details: { url: ledgerUrl(called), redirectedTo: ledgerUrl(url) } },
    )
  }
  let paymentRequired: PaymentRequired
  try {
    paymentRequired = http.getPaymentRequiredResponse(
      (name) => first.headers.get(name),
      await readJson(first),
    )
    if (!Array.isArray(paymentRequired?.accepts)) throw new TypeError('the terms list no offers')
  } catch (cause) {
    throw new TgbpKitError('PAYMENT_NOT_OFFERED', `${url} answered 402 without x402 terms`, {
      cause,
      details: { url },
    })
  }
  return { url, paymentRequired, offer: pickTgbpOffer(paymentRequired, token, network, url) }
}

function pickTgbpOffer(
  paymentRequired: PaymentRequired,
  token: EvmTokenDeployment,
  network: string,
  url: string,
): PaymentRequirements {
  // The terms are the server's unvalidated JSON, so every field the signature
  // depends on is checked by type, with no coercion.
  const offer = paymentRequired.accepts.find(
    (option) =>
      (option.scheme === 'exact' || (option.scheme === 'upto' && bindsFacilitator(option))) &&
      option.network === network &&
      typeof option.asset === 'string' &&
      isAddress(option.asset) &&
      getAddress(option.asset) === getAddress(token.address) &&
      typeof option.amount === 'string' &&
      /^[1-9]\d*$/.test(option.amount) &&
      typeof option.payTo === 'string' &&
      isAddress(option.payTo) &&
      getAddress(option.payTo) !== zeroAddress &&
      Number.isInteger(option.maxTimeoutSeconds) &&
      option.maxTimeoutSeconds > 0 &&
      option.maxTimeoutSeconds <= MAX_PAYMENT_WINDOW_SECONDS &&
      option.extra?.assetTransferMethod === 'permit2' &&
      option.extra?.name === TGBP_EIP712_DOMAIN.name &&
      option.extra?.version === TGBP_EIP712_DOMAIN.version,
  )
  if (!offer) {
    throw new TgbpKitError(
      'PAYMENT_NOT_OFFERED',
      `${url} offers no tGBP payment on ${token.chain} the client accepts: the exact or upto scheme's Permit2 method, the tGBP EIP-712 domain, a payee, and a window of at most ${MAX_PAYMENT_WINDOW_SECONDS}s`,
      { details: { url, chain: token.chain, offers: paymentRequired.accepts.length } },
    )
  }
  return offer
}

/** `url` as a response reports it: a fetch never sends the fragment. */
function withoutFragment(url: string): string {
  const parsed = new URL(url)
  parsed.hash = ''
  return parsed.href
}

/** The authority a receipt records. Mandates are not accepted yet, so `mandate` is null. */
function authority(policyHash: string, rule: string): ReceiptAuthority {
  return { policy_hash: policyHash, rule, mandate: null }
}

/** Adds what the receipt ledger recorded to a kit error's details; other errors carry none. */
function annotate(error: unknown, extra: Record<string, unknown>): void {
  if (isTgbpKitError(error)) Object.assign(error.details as Record<string, unknown>, extra)
}

/**
 * The outcome of a payment that threw once allowed. `PAYMENT_UNCONFIRMED` was sent and may have
 * settled, so it is `unconfirmed`; everything else is `failed`. A cancel or timeout before the
 * paid request is sent throws the signal's reason, recorded as `CANCELLED`; once sent, the kit
 * reports it as `PAYMENT_UNCONFIRMED`.
 */
function failedOutcome(receipt: string, error: unknown, signal: AbortSignal): OutcomeFields {
  let code = 'ERROR'
  let deadline: unknown
  if (isTgbpKitError(error)) {
    code = error.code
    deadline = error.details.deadline
  } else if (signal.aborted && error === signal.reason) {
    // The caller's own reason, whatever it is: a cancel names no error of the kit's.
    code = 'CANCELLED'
  } else {
    const name = (error as { name?: unknown } | null)?.name
    if (name === 'AbortError' || name === 'TimeoutError') code = 'CANCELLED'
  }
  return {
    receipt,
    // The seller reports an already settled payment as gone through, so "failed" would understate it.
    outcome:
      code === 'PAYMENT_UNCONFIRMED' || code === 'PAYMENT_ALREADY_SETTLED'
        ? 'unconfirmed'
        : 'failed',
    error: code,
    ...(typeof deadline === 'number' ? { deadline } : {}),
  }
}

/** Refuses a payment whose receipt cannot be written. */
function receiptsDenied(
  receipts: ReceiptLedger,
  url: string,
  consequence: string,
  cause: unknown,
): TgbpKitError {
  return new TgbpKitError(
    'SPEND_POLICY_DENIED',
    `Spend policy refused x402: the receipt ledger ${receipts.path} cannot be written, so ${consequence}`,
    {
      cause,
      details: {
        action: 'x402',
        url,
        rule: 'receipts',
        receiptsPath: receipts.path,
        receiptError: errorMessage(cause),
      },
    },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** An upto payment's signature names the facilitator that may settle it, so the offer must. */
function bindsFacilitator(option: PaymentRequirements): boolean {
  const facilitator = option.extra?.facilitatorAddress
  return (
    typeof facilitator === 'string' &&
    isAddress(facilitator) &&
    getAddress(facilitator) !== zeroAddress
  )
}

/** The URL as the ledger records it: credentials, query and fragment may carry secrets. */
function ledgerUrl(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

/** The Unix time (seconds) after which the signed Permit2 transfer can no longer settle. */
function signedDeadline(payload: PaymentPayload): number | undefined {
  const authorization = (payload.payload as { permit2Authorization?: { deadline?: unknown } })
    .permit2Authorization
  const deadline = Number(authorization?.deadline)
  return Number.isSafeInteger(deadline) ? deadline : undefined
}

function unconfirmed(
  message: string,
  details: Record<string, unknown>,
  cause: unknown,
): TgbpKitError {
  return new TgbpKitError(
    'PAYMENT_UNCONFIRMED',
    `${message}; the signed payment may still settle until its deadline, so check the payer's balance before retrying`,
    { cause, details },
  )
}

/** `details` with the pending settlement's transaction hash, once the server has named one. */
function withTransaction(
  details: Record<string, unknown>,
  transaction: string,
): Record<string, unknown> {
  return transaction === '' ? details : { ...details, transaction }
}

/**
 * `value` when it has the shape of an EVM transaction hash, else ''. The
 * server's settlement is unvalidated JSON that reaches an agent's context, so
 * anything else is dropped.
 */
function transactionHash(value: unknown): string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value : ''
}

/**
 * The settlement a 503 reports as still pending, or undefined for any other
 * answer. Its transaction is the hash the server reported, or ''.
 */
function readPending(
  response: Response,
  http: x402HTTPClient,
): { transaction: string } | undefined {
  if (response.status !== 503) return undefined
  let settlement: SettleResponse
  try {
    settlement = http.getPaymentSettleResponse((name) => response.headers.get(name))
  } catch {
    // A 503 without a readable settlement is not a pending payment; the caller reports it.
    return undefined
  }
  if (settlement?.success !== false || settlement.errorReason !== SETTLEMENT_PENDING) {
    return undefined
  }
  return { transaction: transactionHash(settlement.transaction) }
}

/**
 * The wait a `Retry-After` header asks for, in seconds: delay-seconds or an
 * HTTP date. A missing or unreadable header waits the seller default. The
 * wait is at least a second, so a server cannot make the client resend in a
 * tight loop.
 */
function retryAfterSeconds(header: string | null, now = Date.now()): number {
  let seconds = SETTLEMENT_RETRY_AFTER_SECONDS
  if (header !== null && /^\s*\d+\s*$/.test(header)) {
    seconds = Number(header)
  } else if (header !== null && /[A-Za-z]/.test(header)) {
    // Only an HTTP date has letters; Date.parse would read a bare number such as "1.5" as a date.
    const date = Date.parse(header)
    if (Number.isFinite(date)) seconds = (date - now) / 1000
  }
  return Math.max(1, seconds)
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}

/**
 * Caps a server-supplied reason, which lands in logs and in an agent's context.
 * The server's JSON is unvalidated, so anything but a string counts as no reason.
 */
function clip(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  return text.length <= 200 ? text : `${text.slice(0, 200)}…`
}

/** The terms travel in a header, so a body this size is plenty. */
const MAX_TERMS_BODY_BYTES = 64 * 1024

async function readJson(response: Response): Promise<unknown> {
  const { text, truncated } = await readCapped(response, MAX_TERMS_BODY_BYTES)
  if (truncated) return undefined
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    // The terms travel in the PAYMENT-REQUIRED header; a body that is not JSON is ignored.
    return undefined
  }
}
