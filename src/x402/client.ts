import type { Rpc, Address as SolanaAddress, SolanaRpcApi, TransactionSigner } from '@solana/kit'
import { x402Client, x402HTTPClient } from '@x402/core/client'
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types'
import { type ClientEvmSigner, PERMIT2_ADDRESS } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import {
  type Address,
  erc20Abi,
  getAddress,
  type Hash,
  isAddress,
  type PublicClient,
  type WalletClient,
  zeroAddress,
} from 'viem'

import type { SpendGuard, SpendRecord, SpendRequest } from '../agent/guard.js'
import type { LedgerEntry } from '../agent/ledger.js'
import type { MandateRef } from '../agent/mandates.js'
import {
  matchService,
  POLICY_DECIMALS,
  sameDestination,
  type X402Service,
} from '../agent/policy.js'
import {
  type OutcomeFields,
  type ReceiptAuthority,
  type ReceiptLedger,
  type ReceiptRecord,
  spendPolicyHash,
} from '../agent/receipts.js'
import { formatAmount, parseAmount } from '../amount.js'
import { generateIdempotencyKey } from '../api/http.js'
import type { SwapIntent, TgbpSwapClient } from '../api/swap.js'
import { readCapped } from '../body.js'
import { isTgbpKitError, TgbpKitError } from '../errors.js'
import { tgbpAbi } from '../evm/abi.js'
import { assertCanTransfer, assertClientChain } from '../evm/checks.js'
import { transfer } from '../evm/index.js'
import type {
  EvmTokenDeployment,
  SolanaTokenDeployment,
  TokenDeployment,
} from '../registry/index.js'
import { isSolanaAddress } from './address.js'
import {
  MAX_PAYMENT_WINDOW_SECONDS,
  PAYMENT_ALREADY_SETTLED,
  penceToBaseUnits,
  SETTLEMENT_PENDING,
  SETTLEMENT_RETRY_AFTER_SECONDS,
  SOLANA_SEND_FAILED,
  TGBP_BASE_SEPOLIA,
  TGBP_EIP712_DOMAIN,
  TGBP_SOLANA_DEVNET,
  USDC_BASE,
  x402Network,
} from './token.js'

export {
  MAX_PAYMENT_WINDOW_SECONDS,
  penceToBaseUnits,
  TGBP_BASE_SEPOLIA,
  TGBP_SOLANA_DEVNET,
  USDC_BASE,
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
  /**
   * Pays a seller that offers no tGBP payment but prices in USDC, by swapping the payer's tGBP to
   * USDC at payment time. Used only when the guard's policy sets `x402.swapToUsdc`. Needs tGBP on
   * Base mainnet as `token`, and a guard from `createSpendGuard`, which records each swap.
   */
  usdcSwap?: TgbpUsdcSwapOptions
}

export interface TgbpUsdcSwapOptions {
  /** The swap API client, from `createTgbpSwapClient`. */
  swap: Pick<
    TgbpSwapClient,
    | 'getQuote'
    | 'getLimits'
    | 'getDepositSession'
    | 'createSwapIntent'
    | 'getSwapIntent'
    | 'cancelSwapIntent'
  >
  /** How often to read a swap intent while it converts, in milliseconds. Default 5000. */
  pollIntervalMs?: number
}

export interface TgbpPaymentContext {
  /**
   * Why the agent is paying, at most `MAX_REASON_LENGTH` characters. The spend
   * ledger records it. Every call needs one.
   */
  reason: string
  /** Lowers `maxPencePerRequest` for this call only, in whole pence. */
  maxPence?: number | bigint
  /**
   * AP2 v0.2 mandates to pay under: a Payment Mandate, a Checkout Mandate, or
   * one of each, each a compact SD-JWT or a `~~`-joined chain. The guard
   * refuses a payment any of them does not allow. Without one, only the
   * spend policy decides.
   */
  mandate?: string | readonly string[]
}

export interface TgbpPaidResponse<Payee extends string = Address> {
  response: Response
  /**
   * The settlement the server reported, when the client paid. `transaction`
   * is the on-chain transaction hash, or the signature on Solana. The
   * facilitator reported it: read the receipt before treating the payment as
   * final. Undefined when the route was free.
   */
  settlement?: SettleResponse
  /**
   * The price paid, in tGBP base units, or USDC base units when `asset` is `USDC`. Undefined
   * when the route was free.
   */
  amount?: bigint
  /** Who was paid. Undefined when the route was free. */
  payTo?: Payee
  /** The payment's signed receipt, when the fetch has a receipt ledger and the client paid. */
  receipt?: TgbpPaymentReceipt
  /** `USDC` when the seller was paid in USDC; undefined for tGBP. */
  asset?: 'USDC'
  /** Why the spend ledger could not record that a USDC payment settled. The payment still settled. */
  recordError?: string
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

/** A payment `fetch`: the request, its init, and why the agent pays. */
export type TgbpPaymentFetch<Payee extends string = Address> = (
  input: string | URL | Request,
  init: RequestInit | undefined,
  payment: TgbpPaymentContext,
) => Promise<TgbpPaidResponse<Payee>>

/**
 * Returns a `fetch` that pays x402 routes in tGBP. On a 402 it picks the
 * server's tGBP offer, checks it, signs a Permit2 transfer, and sends the
 * request again with the payment. When the server offers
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
 *
 * With `usdcSwap`, and a policy that sets `x402.swapToUsdc`, a seller that
 * offers no tGBP payment but takes USDC on Base is paid in USDC. The client
 * quotes the swap and asks the guard about the price's pound value first. It
 * then spends the payer's USDC, and swaps tGBP for any shortfall: the guard
 * authorizes that swap at its tGBP cost, which is what the daily cap counts.
 * A swap that has not converted when the seller's payment window closes throws
 * `SWAP_NOT_READY` and pays nothing; the next USDC payment spends what it
 * delivers, and waits on it rather than start a second swap.
 */
export function createTgbpPaymentFetch({
  publicClient,
  walletClient,
  maxPencePerRequest,
  token = TGBP_BASE_SEPOLIA,
  guard,
  receipts,
  fetch: fetchFn = globalThis.fetch,
  usdcSwap,
}: TgbpPaymentFetchOptions): TgbpPaymentFetch {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  assertGuard(guard)
  const payer = account.address
  const network = x402Network(token)
  const limit = penceToBaseUnits(maxPencePerRequest, token)

  const signer: ClientEvmSigner = {
    address: account.address,
    signTypedData: (message) => walletClient.signTypedData({ account, ...message } as never),
    // The permit needs the payer's token nonce and Permit2 allowance; without
    // readContract the x402 client silently skips the permit.
    readContract: (args) => publicClient.readContract(args as never),
  }
  // The explicit limit check in the payment flow runs first and throws a
  // TgbpKitError; the library's own cap is a second guard on the same limit.
  const client = new x402Client().register(network, new ExactEvmScheme(signer)).setSpendControls({
    allowedAssets: [{ network, asset: token.address, maxAmountPerPayment: limit.toString() }],
  })
  const http = new x402HTTPClient(client)

  if (usdcSwap !== undefined) {
    if (token.chainId !== USDC_BASE.chainId) {
      throw new Error("usdcSwap pays USDC on Base mainnet only: pass `token: getEvmToken('base')`")
    }
    if (typeof guard.record !== 'function' || typeof guard.records !== 'function') {
      throw new Error('usdcSwap needs a guard from createSpendGuard, which records each swap')
    }
  }
  // A seller priced in USDC is paid only when the policy allows the swaps that buy the USDC.
  const swapping =
    usdcSwap !== undefined && guard.policy.x402?.swapToUsdc === true ? usdcSwap : undefined

  return paymentFetch<Address>(
    {
      token,
      network,
      payer,
      limit,
      http,
      pickOffer: (paymentRequired, url) => pickEvmOffer(paymentRequired, token, network, url),
      payee: (offer) => getAddress(offer.payTo),
      async check(paymentRequired, payTo, amount, url) {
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
      },
      sign: (paymentRequired, offer) => signEvm(http, paymentRequired, offer),
      transactionId: evmTransactionHash,
      isPayer: (reported) => isAddress(reported) && getAddress(reported) === payer,
      ...(swapping === undefined
        ? {}
        : {
            usdc: usdcRail(swapping, {
              token,
              network,
              payer,
              publicClient,
              walletClient,
              signer,
              guard,
            }),
          }),
    },
    guard,
    receipts,
    fetchFn,
  )
}

/** Signs an EVM payment through `http`'s x402 client: a Permit2 transfer, or a USDC EIP-3009 authorization. */
async function signEvm(
  http: x402HTTPClient,
  paymentRequired: PaymentRequired,
  offer: PaymentRequirements,
): Promise<SignedPayment> {
  const payload = await http.createPaymentPayload({ ...paymentRequired, accepts: [offer] })
  // The window is the most the signature can live, so it bounds an unreadable deadline.
  const deadline =
    signedDeadline(payload) ?? Math.floor(Date.now() / 1000) + offer.maxTimeoutSeconds
  return {
    payload,
    expiry: { deadline },
    until: 'its deadline',
    // Permit2 refuses the transfer after the deadline, and USDC the authorization.
    secondsLeft: async () => deadline - Date.now() / 1000,
  }
}

/**
 * The EVM side of paying a seller in USDC on Base: the swap of the payer's tGBP that buys the
 * USDC, the USDC signature, and the spend ledger's records of both.
 */
function usdcRail(
  { swap, pollIntervalMs = DEFAULT_SWAP_POLL_MS }: TgbpUsdcSwapOptions,
  {
    token,
    network,
    payer,
    publicClient,
    walletClient,
    signer,
    guard,
  }: {
    token: EvmTokenDeployment
    network: `eip155:${number}`
    payer: Address
    publicClient: PublicClient
    walletClient: WalletClient
    signer: ClientEvmSigner
    guard: SpendGuard
  },
): UsdcRail {
  return {
    pickOffer: (paymentRequired) => pickUsdcOffer(paymentRequired, network),
    async quote(amount) {
      // The USDC address is Base mainnet's, so every read and write must be on that chain.
      await assertClientChain(publicClient, token)
      return quoteUsdc(swap, amount, token.decimals)
    },
    hold: (amount, quote, deadline, signal) =>
      holdUsdc(swap, pollIntervalMs, amount, quote, deadline, signal),
    sign(paymentRequired, offer) {
      // A client of its own, whose spend controls allow this one asset at this one price.
      const usdcClient = new x402Client()
        .register(network, new ExactEvmScheme(signer))
        .setSpendControls({
          allowedAssets: [
            {
              network,
              asset: USDC_BASE.address,
              maxAmountPerPayment: BigInt(offer.amount).toString(),
            },
          ],
        })
      return signEvm(new x402HTTPClient(usdcClient), paymentRequired, offer)
    },
    record,
  }

  /**
   * Makes sure the payer holds `amount` USDC: the USDC it holds counts first, then an earlier swap
   * still converting, then a new swap of tGBP for the shortfall. Throws `SWAP_NOT_READY`, paying
   * nothing, when that swap has not converted by `deadline`. Resolves with the swap intent the
   * USDC came from, or undefined when the payer held it already.
   */
  async function holdUsdc(
    swap: SwapApi,
    pollMs: number,
    amount: bigint,
    quote: UsdcQuote,
    deadline: number,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    let balance = await usdcBalance()
    if (balance >= amount) return undefined

    // The swap service allows one active firm quote per customer, so a swap from an earlier
    // payment that is still converting is waited on, never joined by a second.
    const earlier = await unconvertedSwap()
    if (earlier?.swapIntentId !== undefined) {
      const id = earlier.swapIntentId
      const status = await intentStatus(swap, id)
      const final =
        status === 'active' ? await waitForIntent(swap, id, pollMs, deadline, signal) : status
      if (final === 'converted') {
        await record(swapRecord('swap-converted', earlier.amount, { ...earlier, status: final }))
        balance = await usdcBalance()
        if (balance >= amount) return id
      } else if (status === 'active') {
        // It did not convert while this payment waited, so this payment starts no second swap.
        signal.throwIfAborted()
        throw swapNotReady(id, earlier.transaction, final)
      }
      // Otherwise it had ended unconverted, or cannot be read: the swap service refuses the new
      // swap below while it is still active.
    }

    const shortfall = amount - balance
    const depositAddress = await swapDepositAddress(swap)
    let swapped: Swapped
    try {
      swapped = await createSwap(swap, shortfall, shortfall === amount ? quote : undefined)
    } catch (error) {
      // Below the swap service's minimum: swap the minimum instead, once.
      const minimum = await swapMinimum(swap, error)
      if (minimum === undefined || minimum <= shortfall) throw error
      swapped = await createSwap(swap, minimum, undefined)
    }
    const swapFields = {
      swapIntentId: swapped.id,
      usdc: formatAmount(swapped.bought, USDC_BASE.decimals),
      rate: swapped.rate,
    }
    const cost = formatAmount(swapped.sourceRaw, token.decimals)

    // The pounds count here, once: the daily cap counts the swap at its tGBP cost.
    try {
      await guard.authorize(
        { action: 'swap', chain: token.chain, destination: payer, amount: cost, ...swapFields },
        signal,
      )
    } catch (error) {
      await cancelIntent(swap, swapped.id, error)
      throw error
    }

    let deposit: Hash
    try {
      ;({ hash: deposit } = await transfer({
        publicClient,
        walletClient,
        chain: token,
        to: depositAddress,
        amount: swapped.sourceRaw,
      }))
    } catch (error) {
      // Only an unconfirmed deposit may still land; any other failure moved nothing.
      const sent = isTgbpKitError(error, 'TRANSFER_UNCONFIRMED')
        ? evmTransactionHash(error.details.hash)
        : ''
      if (sent === '') {
        await cancelIntent(swap, swapped.id, error)
        throw error
      }
      // The intent stays, so the next payment waits on it rather than start a second.
      await record(swapRecord('swap-not-ready', cost, { ...swapFields, transaction: sent })).catch(
        (cause) => annotate(error, { recordError: errorMessage(cause) }),
      )
      throw error
    }

    const status = await waitForIntent(swap, swapped.id, pollMs, deadline, signal)
    if (status !== 'converted') {
      const error = swapNotReady(swapped.id, deposit, status)
      await record(
        swapRecord('swap-not-ready', cost, { ...swapFields, transaction: deposit, status }),
      ).catch((cause) => annotate(error, { recordError: errorMessage(cause) }))
      signal.throwIfAborted()
      throw error
    }
    await record(
      swapRecord('swap-converted', cost, { ...swapFields, transaction: deposit, status }),
    )
    return swapped.id
  }

  /** Registers a firm swap intent that buys at least `target` USDC for the payer, and checks it. */
  async function createSwap(
    swap: SwapApi,
    target: bigint,
    quoted: UsdcQuote | undefined,
  ): Promise<Swapped> {
    const { cost, rate, bufferBps } = quoted ?? (await quoteUsdc(swap, target, token.decimals))
    // A firm quote holds a buffer over the indicative one, so the deposit carries it too.
    const sourceRaw = ceilDiv(cost * BigInt(10_000 + bufferBps), 10_000n)
    const id = generateIdempotencyKey()
    const { data: intent } = await swap.createSwapIntent({
      id,
      chainId: USDC_BASE.swapChainId,
      destinationChainId: USDC_BASE.swapChainId,
      direction: 'TGBP_TO_USDC',
      recipientAddress: payer,
      sourceRawAmount: sourceRaw.toString(),
    })
    const mismatch = intentMismatch(intent, { id, payer, sourceRaw, target })
    if (mismatch !== undefined) {
      const cancelError = await cancelIntent(swap, id, undefined)
      throw new Error(
        `Swap intent ${id} does not match the request (${mismatch}); nothing was swapped or paid. ${
          cancelError === undefined
            ? 'It was cancelled.'
            : `Cancelling it failed, so send no funds for it: ${cancelError}`
        }`,
      )
    }
    return { id, sourceRaw, bought: BigInt(intent.targetRawAmount as string), rate }
  }

  /** A record of a swap that buys USDC for the payer. */
  function swapRecord(
    record: 'swap-not-ready' | 'swap-converted',
    amount: string,
    fields: Pick<LedgerEntry, 'swapIntentId' | 'usdc' | 'rate' | 'transaction' | 'status'>,
  ): SpendRecord {
    const { swapIntentId, usdc, rate, transaction, status } = fields
    return {
      record,
      action: 'swap',
      chain: token.chain,
      destination: payer,
      amount,
      swapIntentId,
      ...(usdc === undefined ? {} : { usdc }),
      ...(rate === undefined ? {} : { rate }),
      ...(transaction === undefined ? {} : { transaction }),
      ...(status === undefined ? {} : { status }),
    }
  }

  /**
   * The latest swap for this payer that the ledger records as not converted in time, unless a
   * later record says it converted.
   */
  async function unconvertedSwap(): Promise<LedgerEntry | undefined> {
    const mine = (await records()).filter(
      (entry) =>
        entry.chain === token.chain &&
        sameDestination(entry.destination, payer) &&
        entry.swapIntentId !== undefined,
    )
    const last = [...mine].reverse().find((entry) => entry.record === 'swap-not-ready')
    const converted = mine.some(
      (entry) => entry.record === 'swap-converted' && entry.swapIntentId === last?.swapIntentId,
    )
    return converted ? undefined : last
  }

  async function usdcBalance(): Promise<bigint> {
    return publicClient.readContract({
      address: USDC_BASE.address,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [payer],
    })
  }

  /** `usdcSwap` is refused at construction without a guard that keeps records. */
  async function record(fields: SpendRecord): Promise<LedgerEntry> {
    if (typeof guard.record !== 'function') throw new Error('the spend guard keeps no records')
    return guard.record(fields)
  }

  async function records(): Promise<LedgerEntry[]> {
    if (typeof guard.records !== 'function') throw new Error('the spend guard keeps no records')
    return guard.records()
  }
}

export interface TgbpSolanaPaymentFetchOptions {
  /** Reads the payer's and the payee's tGBP token accounts, the latest blockhash and the block height. */
  rpc: Rpc<SolanaRpcApi>
  /** Signs the tGBP transfer. It pays no fee: the facilitator does. */
  signer: TransactionSigner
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
  /** Defaults to tGBP on Solana devnet. */
  token?: SolanaTokenDeployment
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/**
 * Returns a `fetch` that pays x402 routes in tGBP on Solana, by the same rules
 * as `createTgbpPaymentFetch`: the same redirect checks, limits, spend guard,
 * ledger entry, cancel handling and errors.
 *
 * On a 402 it picks the server's tGBP offer for the SPL mint and signs a
 * transaction of exactly three instructions: a compute unit limit, a compute
 * unit price, and one tGBP `transferChecked` to the payee's token account.
 * There is no Memo, so a wallet policy that reads a single SPL transfer can
 * check its amount and payee. The facilitator named in the offer's
 * `extra.feePayer` pays the fee, so the payer needs test tGBP but no SOL. An
 * offer that asks for a memo, or names the payer as fee payer, is refused.
 *
 * Before signing it reads both token accounts, and throws `ADDRESS_BANNED`
 * when either is frozen, `INSUFFICIENT_BALANCE` when the payer holds too
 * little, and `PAYMENT_NOT_OFFERED` when the payee has no tGBP token account,
 * since the facilitator does not create one.
 *
 * A signed transaction can land until its blockhash expires, about a minute
 * after signing: `details.lastValidBlockHeight` is the last block height it
 * can land in. Check the payer's balance, or wait until the block height at
 * `confirmed` commitment passes that height, before retrying a
 * `PAYMENT_REFUSED` or `PAYMENT_UNCONFIRMED` payment. An offer's
 * `maxTimeoutSeconds` cannot outlast the blockhash. A settlement the server
 * reports pending is resent, as on Base, until the blockhash expires; `rpc`
 * reads the block height at `confirmed` commitment to tell when.
 *
 * It needs the `@solana/kit` and `@solana-program/token` packages, and loads
 * them on the first payment.
 */
export function createTgbpSolanaPaymentFetch({
  rpc,
  signer,
  maxPencePerRequest,
  token = TGBP_SOLANA_DEVNET,
  guard,
  receipts,
  fetch: fetchFn = globalThis.fetch,
}: TgbpSolanaPaymentFetchOptions): TgbpPaymentFetch<string> {
  if (!isSolanaAddress(signer?.address)) {
    throw new Error('Pass a Solana `signer`: a TransactionSigner from @solana/kit')
  }
  assertGuard(guard)
  const payer = signer.address
  const network = x402Network(token)
  const limit = penceToBaseUnits(maxPencePerRequest, token)
  let solana: Promise<{ scheme: SolanaScheme; module: typeof import('./solana.js') }> | undefined
  const load = () => {
    solana ??= loadSolana().then((module) => ({
      module,
      scheme: module.exactSolanaScheme(rpc, signer, token),
    }))
    return solana
  }
  let signing: x402HTTPClient | undefined

  return paymentFetch<string>(
    {
      token,
      network,
      payer,
      limit,
      http: new x402HTTPClient(new x402Client()),
      pickOffer: (paymentRequired, url) =>
        pickSolanaOffer(paymentRequired, token, network, payer, url),
      payee: (offer) => offer.payTo,
      async check(_paymentRequired, payTo, amount) {
        const { module } = await load()
        await module.assertCanPay(rpc, token, payer, payTo as SolanaAddress, amount)
      },
      async sign(paymentRequired, offer) {
        const { scheme } = await load()
        // The library's own cap is a second guard on the limit the payment flow checks first.
        signing ??= new x402HTTPClient(
          new x402Client().register(network, scheme).setSpendControls({
            allowedAssets: [
              { network, asset: token.address, maxAmountPerPayment: limit.toString() },
            ],
          }),
        )
        const payload = await signing.createPaymentPayload({ ...paymentRequired, accepts: [offer] })
        const signed = scheme.signed()
        if (signed === undefined || signed.transaction !== payload.payload.transaction) {
          throw new Error('the Solana payment was not built by the kit')
        }
        const height = signed.lastValidBlockHeight
        const signedAt = Date.now() / 1000
        return {
          payload,
          expiry: { lastValidBlockHeight: height },
          until: `its blockhash expires after block height ${height}`,
          // The chain refuses the transaction once the confirmed block height passes `height`.
          // A stalled or lagging RPC may never report that, so the payment window bounds it too.
          secondsLeft: async (abortSignal) => {
            const current = await rpc
              .getBlockHeight({ commitment: 'confirmed' })
              .send({ abortSignal })
            return Math.min(
              Number(height - current) * SOLANA_SECONDS_PER_BLOCK,
              signedAt + MAX_PAYMENT_WINDOW_SECONDS - Date.now() / 1000,
            )
          },
        }
      },
      transactionId: solanaSignature,
      isPayer: (reported) => reported === payer,
    },
    guard,
    receipts,
    fetchFn,
  )
}

type SolanaScheme = ReturnType<typeof import('./solana.js')['exactSolanaScheme']>

/** `@solana/kit` and `@solana-program/token` are optional peers, so the Solana side loads on first use. */
async function loadSolana(): Promise<typeof import('./solana.js')> {
  try {
    return await import('./solana.js')
  } catch (cause) {
    const missing =
      (cause as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND' &&
      /Cannot find package '(@solana\/kit|@solana-program\/token)'/.test(
        String((cause as { message?: unknown }).message),
      )
    if (!missing) throw cause
    throw new Error(
      'x402 payments on Solana need @solana/kit and @solana-program/token; install them and restart the process',
      {
        cause,
      },
    )
  }
}

function assertGuard(guard: SpendGuard): void {
  // The first request reads the policy's x402 services, so a guard without a policy fails here.
  if (typeof guard?.authorize !== 'function' || !guard.policy) {
    throw new Error('Pass a spend guard: `guard: createSpendGuard({ policy, ledgerPath })`')
  }
}

/** What differs between paying on an EVM chain and on Solana. */
interface PaymentRail<Payee extends string> {
  token: TokenDeployment
  network: string
  payer: string
  /** The most one payment may cost, in base units. */
  limit: bigint
  /** Reads the server's terms. */
  http: x402HTTPClient
  /** The server's tGBP offer the client accepts, or `PAYMENT_NOT_OFFERED`. */
  pickOffer: (paymentRequired: PaymentRequired, url: string) => PaymentRequirements
  payee: (offer: PaymentRequirements) => Payee
  /** On-chain checks before the guard is asked; throws a `TgbpKitError` to refuse. */
  check: (
    paymentRequired: PaymentRequired,
    payTo: Payee,
    amount: bigint,
    url: string,
  ) => Promise<void>
  /**
   * Signs the payment. `expiry` goes into the details of a refused or
   * unconfirmed payment, and `until` says in words how long it can still land.
   * `secondsLeft` estimates how long the signed payment can still land, and
   * bounds the resends of a pending settlement.
   */
  sign: SignPayment
  /**
   * `value` when it has the shape of a transaction id on this chain, else ''.
   * The server's settlement is unvalidated JSON that reaches an agent's context.
   */
  transactionId: (value: unknown) => string
  /** True when a settlement's reported payer is this client's payer. */
  isPayer: (reported: string) => boolean
  /**
   * Pays a seller that offers no tGBP payment but prices in USDC on Base. Only an EVM rail with
   * `usdcSwap`, under a policy that sets `x402.swapToUsdc`, has one.
   */
  usdc?: UsdcRail
}

type SignPayment = (
  paymentRequired: PaymentRequired,
  offer: PaymentRequirements,
) => Promise<SignedPayment>

interface SignedPayment {
  payload: PaymentPayload
  expiry: Record<string, unknown>
  until: string
  secondsLeft: (signal: AbortSignal) => Promise<number>
}

/** What paying a seller in USDC on Base needs from the EVM side, from `usdcRail`. */
interface UsdcRail {
  /** The server's USDC offer on Base the client accepts, or undefined. */
  pickOffer: (paymentRequired: PaymentRequired) => PaymentRequirements | undefined
  /** Checks the client is on Base mainnet, and quotes the tGBP cost of `amount` USDC. */
  quote: (amount: bigint) => Promise<UsdcQuote>
  /**
   * Makes sure the payer holds `amount` USDC by `deadline`, swapping tGBP for any shortfall.
   * Resolves with the swap intent the USDC came from, or undefined when the payer held it already.
   */
  hold: (
    amount: bigint,
    quote: UsdcQuote,
    deadline: number,
    signal: AbortSignal,
  ) => Promise<string | undefined>
  /** Signs the USDC payment, under spend controls that allow only the offer's USDC amount. */
  sign: SignPayment
  /** Records in the spend ledger. */
  record: (fields: SpendRecord) => Promise<LedgerEntry>
}

/** The payment flow both chains share, as a `fetch` that makes one payment at a time. */
function paymentFetch<Payee extends string>(
  rail: PaymentRail<Payee>,
  guard: SpendGuard,
  receipts: ReceiptLedger | undefined,
  fetchFn: typeof fetch,
): TgbpPaymentFetch<Payee> {
  const { token, network, payer, limit, http } = rail
  // The policy cannot change under a guard, so its hash is taken once.
  const policyHash = receipts ? spendPolicyHash(guard.policy) : ''

  async function pay(
    input: string | URL | Request,
    init: RequestInit | undefined,
    payment: TgbpPaymentContext,
  ): Promise<TgbpPaidResponse<Payee>> {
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
    // The seller's payment window counts from its 402.
    const asked = Date.now()

    const { url, paymentRequired, offer, inUsdc } = await readTerms(
      first.response,
      request.url,
      first.url,
      http,
      rail.pickOffer,
      rail.usdc?.pickOffer,
    )
    if (inUsdc && rail.usdc) {
      return payInUsdc(
        rail.usdc,
        request,
        first,
        url,
        paymentRequired,
        offer,
        callLimit,
        asked,
        payment,
      )
    }
    const amount = BigInt(offer.amount)
    if (amount > callLimit) {
      throw new TgbpKitError(
        'PAYMENT_OVER_LIMIT',
        `${url} asks ${amount} tGBP base units, above the limit of ${callLimit}`,
        { details: { url, amount, limit: callLimit } },
      )
    }
    const payTo = rail.payee(offer)
    await rail.check(paymentRequired, payTo, amount, url)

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
    return authorizeAndSend(
      request,
      decision,
      {
        action: 'x402',
        chain: token.chain,
        destination: payTo,
        amount: formatAmount(amount, token.decimals),
        url: decision.url,
        reason: payment.reason,
        ...(payment.mandate === undefined ? {} : { mandate: payment.mandate }),
      },
      () => send(request, first, url, paymentRequired, offer, amount, payTo),
    )
  }

  /**
   * Asks the guard about `spend` and runs `sendPayment` once it is allowed, writing the receipt
   * for the decision and the outcome of an allowed payment when the fetch has a receipt ledger.
   */
  async function authorizeAndSend(
    request: Request,
    decision: Decision,
    spend: SpendRequest,
    sendPayment: () => Promise<TgbpPaidResponse<Payee>>,
  ): Promise<TgbpPaidResponse<Payee>> {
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
      entry = await guard.authorize(spend, request.signal)
      // A guard that took no account of the mandate must not pay as if it had.
      if (
        spend.action === 'x402' &&
        spend.mandate !== undefined &&
        mandateOf(entry?.mandate) === null
      ) {
        throw new TgbpKitError(
          'SPEND_POLICY_DENIED',
          'the spend guard checked no mandate, so a payment made under one is refused',
          { details: { rule: 'mandate', url: decision.url } },
        )
      }
    } catch (error) {
      // A refusal is a decision, so it gets a receipt. A cancel or a malformed request is not.
      if (receipts && isTgbpKitError(error, 'SPEND_POLICY_DENIED')) {
        const rule = error.details.rule
        await receipts
          .recordReceipt({
            ...decision,
            authority: authority(
              policyHash,
              typeof rule === 'string' ? rule : 'unknown',
              mandateOf(error.details.mandate),
            ),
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
            mandateOf(entry?.mandate),
          ),
          outcome: 'authorized',
        })
      } catch (cause) {
        // Nothing is signed without a receipt. The guard's entry stays: the ledger may overstate.
        throw receiptsDenied(receipts, decision.url, 'the payment was not signed', cause)
      }
    }

    let paid: TgbpPaidResponse<Payee>
    try {
      paid = await sendPayment()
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

  /** Signs the payment with `via`'s signer and sends the priced request with it. */
  async function send(
    request: Request,
    first: FirstAnswer,
    url: string,
    paymentRequired: PaymentRequired,
    offer: PaymentRequirements,
    amount: bigint,
    payTo: Payee,
    via: { sign: SignPayment; asset: string } = { sign: rail.sign, asset: 'tGBP' },
  ): Promise<TgbpPaidResponse<Payee>> {
    // A cancel after the guard recorded the payment signs nothing, and the entry stays: the ledger
    // may overstate, never understate.
    request.signal.throwIfAborted()

    const { payload, expiry, until, secondsLeft } = await via.sign(paymentRequired, offer)
    const signed = { url, payer, payTo, amount, network, ...expiry }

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
          until,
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
      const pendingAnswer = readPending(response, http, rail.transactionId)
      if (pendingAnswer === undefined) break
      pending = true
      transaction = pendingAnswer.transaction || transaction
      let left: number
      try {
        left = await secondsLeft(request.signal)
      } catch (cause) {
        throw unconfirmed(
          `${url} reports the payment settling, and the time it can still land could not be read`,
          until,
          { ...withTransaction(signed, transaction), reason: SETTLEMENT_PENDING, response },
          cause,
        )
      }
      // The signed payment cannot land once it expires, so the last resend goes out then. NaN stops too.
      if (!(left >= 1)) {
        throw unconfirmed(
          `${url} still reports the payment settling as it expires`,
          until,
          { ...withTransaction(signed, transaction), reason: SETTLEMENT_PENDING, response },
          undefined,
        )
      }
      // Capped at the payment window, which also keeps it within what setTimeout can wait.
      const wait = Math.min(
        retryAfterSeconds(response.headers.get('Retry-After')),
        left,
        MAX_PAYMENT_WINDOW_SECONDS,
      )
      // The response carries nothing the client uses, so a failure to cancel it changes nothing.
      await response.body?.cancel().catch(() => undefined)
      try {
        await sleep(wait * 1000, request.signal)
      } catch (cause) {
        throw unconfirmed(
          `the wait to resend a pending payment to ${url} was cancelled`,
          until,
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
      } catch (error) {
        // No settlement header; it explains the refusal only when the terms gave no reason.
        if (typeof reason !== 'string') cause ??= error
      }
      if (typeof reason !== 'string') reason = refusal?.errorReason
      transaction = rail.transactionId(refusal?.transaction) || transaction
      if (reason === PAYMENT_ALREADY_SETTLED) {
        throw new TgbpKitError(
          'PAYMENT_ALREADY_SETTLED',
          `${url} reports this payment already settled and bought a response this call did not receive; check the payer's balance, and do not pay for it again while it shows the payment`,
          { cause, details: { ...withTransaction(signed, transaction), reason, response } },
        )
      }
      // A refusal of a payment that was pending, or one that names its transaction, does not prove
      // nothing moved. Nor does a Solana send that failed: the cluster may have taken it anyway.
      if (
        pending ||
        reason === SETTLEMENT_PENDING ||
        reason === SOLANA_SEND_FAILED ||
        transaction !== ''
      ) {
        throw unconfirmed(
          `${url} answered 402 (${clip(reason) ?? 'no reason given'}) for a payment that may still land`,
          until,
          { ...withTransaction(signed, transaction), reason: clip(reason), response },
          cause,
        )
      }
      throw new TgbpKitError(
        'PAYMENT_REFUSED',
        `${url} refused the ${via.asset} payment: ${clip(reason) ?? 'no reason given'}`,
        { cause, details: { ...signed, reason: clip(reason), response } },
      )
    }
    // Every outcome from here names the transaction the server reported while the payment was pending.
    const sent = withTransaction(signed, transaction)
    if (!response.headers.has('PAYMENT-RESPONSE') && !response.headers.has('X-PAYMENT-RESPONSE')) {
      throw unconfirmed(
        `${url} answered ${response.status} with no settlement`,
        until,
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
        until,
        { ...sent, response },
        cause,
      )
    }
    if (settlement.success !== true) {
      throw unconfirmed(
        `${url} has not settled the ${via.asset} payment: ${clip(settlement.errorReason) ?? 'no reason given'}`,
        until,
        { ...sent, response, settlement },
        undefined,
      )
    }
    if (
      typeof settlement.transaction !== 'string' ||
      settlement.transaction === '' ||
      settlement.network !== network ||
      (settlement.payer !== undefined &&
        (typeof settlement.payer !== 'string' || !rail.isPayer(settlement.payer)))
    ) {
      throw unconfirmed(
        `${url} reported a settlement that does not match this payment`,
        until,
        { ...sent, response, settlement },
        undefined,
      )
    }
    return { response, settlement, amount, payTo }
  }

  /**
   * Pays an offer priced in USDC on Base: quotes the swap, asks the guard about the price's pound
   * value, makes sure the payer holds the USDC, then pays the seller from it.
   */
  async function payInUsdc(
    usdcRail: UsdcRail,
    request: Request,
    first: FirstAnswer,
    url: string,
    paymentRequired: PaymentRequired,
    offer: PaymentRequirements,
    callLimit: bigint,
    asked: number,
    payment: TgbpPaymentContext,
  ): Promise<TgbpPaidResponse<Payee>> {
    const deadline = asked + offer.maxTimeoutSeconds * 1000
    const amount = BigInt(offer.amount)
    const payTo = rail.payee(offer)
    const usdc = formatAmount(amount, USDC_BASE.decimals)
    const quote = await usdcRail.quote(amount)
    if (quote.cost > callLimit) {
      throw new TgbpKitError(
        'PAYMENT_OVER_LIMIT',
        `${url} asks ${usdc} USDC, which costs ${quote.cost} tGBP base units, above the limit of ${callLimit}`,
        { details: { url, amount: quote.cost, usdc, limit: callLimit } },
      )
    }

    request.signal.throwIfAborted()
    const pounds = formatAmount(quote.cost, token.decimals)
    const decision: Decision = {
      agent: `${network}:${payer}`,
      payee: { id: payTo },
      asset: USDC_BASE.address,
      network,
      payment_amount: { amount: formatAmount(quote.cost, token.decimals - 2), currency: 'GBP' },
      url: ledgerUrl(url),
      reason: payment.reason,
    }
    const priced = { asset: 'USDC' as const, usdc, rate: quote.rate }
    return authorizeAndSend(
      request,
      decision,
      {
        action: 'x402',
        chain: token.chain,
        destination: payTo,
        amount: pounds,
        url: decision.url,
        reason: payment.reason,
        // The mandate bounds the price's pound value, the amount the guard counts.
        ...(payment.mandate === undefined ? {} : { mandate: payment.mandate }),
        ...priced,
      },
      async () => {
        const swapIntentId = await usdcRail.hold(amount, quote, deadline, request.signal)
        const paid = await send(request, first, url, paymentRequired, offer, amount, payTo, {
          sign: usdcRail.sign,
          asset: 'USDC',
        })
        const transaction = rail.transactionId(paid.settlement?.transaction)
        try {
          await usdcRail.record({
            record: 'settled',
            action: 'x402',
            chain: token.chain,
            destination: payTo,
            amount: pounds,
            url: decision.url,
            ...priced,
            ...(swapIntentId === undefined ? {} : { swapIntentId }),
            ...(transaction === '' ? {} : { transaction }),
          })
          return { ...paid, asset: 'USDC' }
        } catch (cause) {
          // The payment settled: report it, or the caller would pay again.
          return { ...paid, asset: 'USDC', recordError: errorMessage(cause) }
        }
      },
    )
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

export interface TgbpPaymentQuoteOptions<Token extends TokenDeployment = EvmTokenDeployment> {
  /** Defaults to tGBP on Base Sepolia; a Solana token reads the route's Solana offer. */
  token?: Token
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/** What an x402 route asks for, from `quoteTgbpPayment`. */
export type TgbpPaymentQuote<Payee extends string = Address> =
  | { free: true; url: string; status: number }
  | {
      free: false
      /** The URL that asked for payment. */
      url: string
      /** The price, in tGBP base units. */
      amount: bigint
      /** A checksummed EVM address, or a Solana wallet address. */
      payTo: Payee
      network: string
    }

/**
 * Reads the price of an x402 route without paying it: it sends the request
 * once, and on a 402 picks the server's tGBP offer by the same rules as
 * `createTgbpPaymentFetch`, or `createTgbpSolanaPaymentFetch` for a Solana
 * token. It signs nothing and asks no spend guard. A route
 * that does not answer 402 is free; its response is discarded.
 */
export async function quoteTgbpPayment(
  input: string | URL | Request,
  init?: RequestInit,
  options?: TgbpPaymentQuoteOptions<EvmTokenDeployment>,
): Promise<TgbpPaymentQuote>
export async function quoteTgbpPayment(
  input: string | URL | Request,
  init: RequestInit | undefined,
  options: TgbpPaymentQuoteOptions<SolanaTokenDeployment> & { token: SolanaTokenDeployment },
): Promise<TgbpPaymentQuote<string>>
export async function quoteTgbpPayment(
  input: string | URL | Request,
  init?: RequestInit,
  {
    token = TGBP_BASE_SEPOLIA,
    fetch: fetchFn = globalThis.fetch,
  }: TgbpPaymentQuoteOptions<TokenDeployment> = {},
): Promise<TgbpPaymentQuote<string>> {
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
    (terms, at) =>
      token.family === 'evm'
        ? pickEvmOffer(terms, token, network, at)
        : pickSolanaOffer(terms, token, network, undefined, at),
  )
  const payTo = token.family === 'evm' ? getAddress(offer.payTo) : offer.payTo
  return { free: false, url, amount: BigInt(offer.amount), payTo, network }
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
 * `called`, and the tGBP offer the client accepts. With `pickUsdc`, a USDC
 * offer on Base counts when no tGBP offer does, and `inUsdc` says so.
 */
async function readTerms(
  first: Response,
  called: string,
  url: string,
  http: x402HTTPClient,
  pickOffer: (paymentRequired: PaymentRequired, url: string) => PaymentRequirements,
  pickUsdc?: (paymentRequired: PaymentRequired) => PaymentRequirements | undefined,
): Promise<{
  url: string
  paymentRequired: PaymentRequired
  offer: PaymentRequirements
  inUsdc?: true
}> {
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
  try {
    return { url, paymentRequired, offer: pickOffer(paymentRequired, url) }
  } catch (error) {
    // A tGBP offer always wins; USDC counts only when there is none.
    const usdc = pickUsdc?.(paymentRequired)
    if (usdc === undefined) throw error
    return { url, paymentRequired, offer: usdc, inUsdc: true }
  }
}

/**
 * The offer to pay in USDC on Base through EIP-3009, checked field by field as
 * `pickEvmOffer` checks a tGBP offer, or undefined when there is none.
 */
function pickUsdcOffer(
  paymentRequired: PaymentRequired,
  network: string,
): PaymentRequirements | undefined {
  return paymentRequired.accepts.find(
    (option) =>
      option.scheme === 'exact' &&
      option.network === network &&
      network === `eip155:${USDC_BASE.chainId}` &&
      typeof option.asset === 'string' &&
      isAddress(option.asset) &&
      getAddress(option.asset) === USDC_BASE.address &&
      typeof option.amount === 'string' &&
      /^[1-9]\d*$/.test(option.amount) &&
      typeof option.payTo === 'string' &&
      isAddress(option.payTo) &&
      getAddress(option.payTo) !== zeroAddress &&
      Number.isInteger(option.maxTimeoutSeconds) &&
      option.maxTimeoutSeconds > 0 &&
      option.maxTimeoutSeconds <= MAX_PAYMENT_WINDOW_SECONDS &&
      // The x402 client signs EIP-3009 when no method is named.
      (option.extra?.assetTransferMethod === undefined ||
        option.extra.assetTransferMethod === 'eip3009') &&
      option.extra?.name === USDC_BASE.eip712Domain.name &&
      option.extra?.version === USDC_BASE.eip712Domain.version,
  )
}

/** How often to read a swap intent while it converts, by default. */
const DEFAULT_SWAP_POLL_MS = 5_000

type SwapApi = TgbpUsdcSwapOptions['swap']
type SwapStatus = SwapIntent['status']

/** What a receipt records about a payment before the guard decides it. */
type Decision = Pick<
  ReceiptRecord,
  'agent' | 'payee' | 'asset' | 'network' | 'payment_amount' | 'url' | 'reason'
>

/** A swap quote for buying USDC with tGBP. */
interface UsdcQuote {
  /** The tGBP it costs, in base units: the price's pound value. */
  cost: bigint
  /** The quote's effective rate. */
  rate: string
  /** How far the firm quote may sit above this one, in basis points. */
  bufferBps: number
}

/** A firm swap intent registered to buy USDC for the payer. */
interface Swapped {
  id: string
  /** The tGBP to deposit, in base units. */
  sourceRaw: bigint
  /** The USDC it buys, in base units. */
  bought: bigint
  rate: string
}

/** The swap API's quote for buying `usdcRaw` USDC with tGBP of `decimals` decimals. */
async function quoteUsdc(swap: SwapApi, usdcRaw: bigint, decimals: number): Promise<UsdcQuote> {
  const usdc = formatAmount(usdcRaw, USDC_BASE.decimals)
  const quote = (await swap.getQuote({ direction: 'TGBP_TO_USDC', usdcAmount: usdc }))?.data
  // The quote is the API's unvalidated JSON, and its pound value decides every cap.
  let cost: bigint | undefined
  let covers = false
  try {
    cost = parseAmount(quote?.gbpAmount ?? '', decimals)
    covers = parseAmount(quote?.usdcAmount ?? '', USDC_BASE.decimals) >= usdcRaw
    parseAmount(quote?.effectiveRate ?? '', POLICY_DECIMALS)
  } catch {
    cost = undefined
  }
  if (quote?.direction !== 'TGBP_TO_USDC' || cost === undefined || cost <= 0n || !covers) {
    throw new Error(
      `The swap API's quote for ${usdc} USDC cannot be read or does not cover it; nothing was swapped or paid`,
    )
  }
  const buffer = quote.firmQuoteBufferBps
  return {
    cost,
    rate: quote.effectiveRate,
    bufferBps: Number.isSafeInteger(buffer) && (buffer as number) > 0 ? (buffer as number) : 0,
  }
}

/** The address the payer deposits tGBP to for a swap. */
async function swapDepositAddress(swap: SwapApi): Promise<Address> {
  const session = (await swap.getDepositSession())?.data
  const address = session?.depositAddress
  if (
    typeof address !== 'string' ||
    !isAddress(address) ||
    getAddress(address) === zeroAddress ||
    (session?.chainId !== undefined && session.chainId !== USDC_BASE.swapChainId)
  ) {
    throw new Error(
      `The swap API gave no deposit address on ${USDC_BASE.swapChainId}, so nothing was swapped or paid. Create one with createDepositAddress, then pay again.`,
    )
  }
  return getAddress(address)
}

/**
 * The swap service's minimum, in USDC base units, when `error` is its refusal of a smaller
 * swap; otherwise undefined.
 */
async function swapMinimum(swap: SwapApi, error: unknown): Promise<bigint | undefined> {
  const status = isTgbpKitError(error, 'API_ERROR') ? error.details.status : undefined
  if (status !== 400 && status !== 422) return undefined
  try {
    const limits = (await swap.getLimits())?.data
    // A dollar minimum, bought in USDC.
    return parseAmount(limits?.minTransactionUsd ?? '', USDC_BASE.decimals)
  } catch {
    return undefined
  }
}

/** The first field of `intent` that differs from the swap requested, or undefined. */
function intentMismatch(
  intent: SwapIntent | undefined,
  request: { id: string; payer: Address; sourceRaw: bigint; target: bigint },
): string | undefined {
  if (intent?.id !== request.id) return 'id'
  if (intent.chainId !== undefined && intent.chainId !== USDC_BASE.swapChainId) return 'chain'
  if (
    intent.destinationChainId !== undefined &&
    intent.destinationChainId !== USDC_BASE.swapChainId
  ) {
    return 'destination chain'
  }
  if (intent.direction !== 'TGBP_TO_USDC') return 'direction'
  if (intent.recipientAddress?.toLowerCase() !== request.payer.toLowerCase()) return 'recipient'
  if (intent.sourceRawAmount !== request.sourceRaw.toString()) return 'amount'
  if (intent.status !== 'active') return `status ${intent.status}`
  const target = intent.targetRawAmount
  if (typeof target !== 'string' || !/^\d+$/.test(target) || BigInt(target) < request.target) {
    return 'USDC target'
  }
  return undefined
}

/** The swap intent's status, or undefined when it cannot be read. */
async function intentStatus(swap: SwapApi, id: string): Promise<SwapStatus | undefined> {
  try {
    const intent = (await swap.getSwapIntent(id))?.data
    return intent?.id === id ? intent.status : undefined
  } catch {
    // A read that fails says nothing about the swap; the caller reads again or stops waiting.
    return undefined
  }
}

/**
 * Reads the swap intent every `pollMs` until it is no longer active, `deadline` passes or
 * `signal` aborts, and resolves with its last status: undefined when it could not be read.
 */
async function waitForIntent(
  swap: SwapApi,
  id: string,
  pollMs: number,
  deadline: number,
  signal: AbortSignal,
): Promise<SwapStatus | undefined> {
  for (;;) {
    const status = await intentStatus(swap, id)
    const left = deadline - Date.now()
    if ((status !== undefined && status !== 'active') || left <= 0) return status
    try {
      await sleep(Math.min(pollMs, left), signal)
    } catch {
      // A cancel stops the wait; the caller records the swap before it throws.
      return status
    }
  }
}

/**
 * Cancels a swap intent nothing has funded, so nothing can fill it, and notes on a kit `error`
 * whether it did. Resolves with why the cancel failed, or undefined.
 */
async function cancelIntent(
  swap: SwapApi,
  id: string,
  error: unknown,
): Promise<string | undefined> {
  let cancelError: string | undefined
  try {
    const status = (await swap.cancelSwapIntent(id))?.data?.status
    // The swap API answers a cancel with withdrawn; any other status may still fill.
    if (status !== 'withdrawn' && status !== 'cancelled') {
      cancelError = `the swap API answered with status ${status}`
    }
  } catch (cause) {
    cancelError = errorMessage(cause)
  }
  annotate(error, {
    swapIntentId: id,
    swapCancelled: cancelError === undefined,
    ...(cancelError === undefined ? {} : { cancelError }),
  })
  return cancelError
}

function swapNotReady(
  swapIntentId: string,
  depositTransaction: string | undefined,
  status: string | undefined,
): TgbpKitError {
  return new TgbpKitError(
    'SWAP_NOT_READY',
    `Swap intent ${swapIntentId} had not converted tGBP to USDC (${status ?? 'status unknown'}) when the seller's payment window closed, so nothing was paid. USDC it still delivers stays in the wallet, and the next USDC payment spends it first.`,
    {
      details: {
        swapIntentId,
        ...(depositTransaction === undefined ? {} : { depositTransaction }),
        ...(status === undefined ? {} : { status }),
      },
    },
  )
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b
}

function pickEvmOffer(
  paymentRequired: PaymentRequired,
  token: EvmTokenDeployment,
  network: string,
  url: string,
): PaymentRequirements {
  // The terms are the server's unvalidated JSON, so every field the signature
  // depends on is checked by type, with no coercion.
  const offer = paymentRequired.accepts.find(
    (option) =>
      option.scheme === 'exact' &&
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
      `${url} offers no tGBP payment on ${token.chain} the client accepts: the exact scheme's Permit2 method, the tGBP EIP-712 domain, a payee, and a window of at most ${MAX_PAYMENT_WINDOW_SECONDS}s`,
      { details: { url, chain: token.chain, offers: paymentRequired.accepts.length } },
    )
  }
  return offer
}

/**
 * The server's tGBP offer on Solana. Besides the fields every offer needs, the
 * facilitator's fee payer must be a Solana address other than the payer's,
 * so the payer never pays the fee, and the offer must not ask for a memo: a
 * Memo instruction would hide the transfer's amount and payee from a wallet
 * policy. `payer` is undefined for a quote, which signs nothing.
 */
function pickSolanaOffer(
  paymentRequired: PaymentRequired,
  token: SolanaTokenDeployment,
  network: string,
  payer: string | undefined,
  url: string,
): PaymentRequirements {
  // The terms are the server's unvalidated JSON, so every field the transaction
  // depends on is checked by type, with no coercion.
  const offer = paymentRequired.accepts.find(
    (option) =>
      option.scheme === 'exact' &&
      option.network === network &&
      option.asset === token.address &&
      typeof option.amount === 'string' &&
      /^[1-9]\d*$/.test(option.amount) &&
      isSolanaAddress(option.payTo) &&
      option.payTo !== token.address &&
      Number.isInteger(option.maxTimeoutSeconds) &&
      option.maxTimeoutSeconds > 0 &&
      option.maxTimeoutSeconds <= MAX_PAYMENT_WINDOW_SECONDS &&
      isSolanaAddress(option.extra?.feePayer) &&
      option.extra.feePayer !== payer &&
      option.extra.memo === undefined,
  )
  if (!offer) {
    throw new TgbpKitError(
      'PAYMENT_NOT_OFFERED',
      `${url} offers no tGBP payment on ${token.chain} the client accepts: the exact scheme for the tGBP mint, a payee, a facilitator fee payer, no memo, and a window of at most ${MAX_PAYMENT_WINDOW_SECONDS}s`,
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

/** The authority a receipt records. */
function authority(policyHash: string, rule: string, mandate: MandateRef | null): ReceiptAuthority {
  return { policy_hash: policyHash, rule, mandate }
}

/** The mandate a guard reported, or null. A custom guard's value is checked, never trusted. */
function mandateOf(value: unknown): MandateRef | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, type, stage, hash } = value as Record<string, unknown>
  return typeof id === 'string' &&
    typeof hash === 'string' &&
    (type === 'checkout' || type === 'payment') &&
    (stage === 'open' || stage === 'closed')
    ? { id, type, stage, hash }
    : null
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
  let lastValidBlockHeight: unknown
  if (isTgbpKitError(error)) {
    code = error.code
    deadline = error.details.deadline
    lastValidBlockHeight = error.details.lastValidBlockHeight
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
    ...(typeof lastValidBlockHeight === 'bigint'
      ? { last_valid_block_height: lastValidBlockHeight.toString() }
      : {}),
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

/** The URL as the ledger records it: credentials, query and fragment may carry secrets. */
function ledgerUrl(url: string): string {
  const { origin, pathname } = new URL(url)
  return `${origin}${pathname}`
}

/**
 * The Unix time (seconds) after which the signed Permit2 transfer, or EIP-3009 authorization,
 * can no longer settle.
 */
function signedDeadline(payload: PaymentPayload): number | undefined {
  const { permit2Authorization, authorization } = payload.payload as {
    permit2Authorization?: { deadline?: unknown }
    authorization?: { validBefore?: unknown }
  }
  const deadline = Number(
    permit2Authorization ? permit2Authorization.deadline : authorization?.validBefore,
  )
  return Number.isSafeInteger(deadline) ? deadline : undefined
}

function unconfirmed(
  message: string,
  until: string,
  details: Record<string, unknown>,
  cause: unknown,
): TgbpKitError {
  return new TgbpKitError(
    'PAYMENT_UNCONFIRMED',
    `${message}; the signed payment may still settle until ${until}, so check the payer's balance before retrying`,
    { cause, details },
  )
}

/** `details` with the pending settlement's transaction id, once the server has named one. */
function withTransaction(
  details: Record<string, unknown>,
  transaction: string,
): Record<string, unknown> {
  return transaction === '' ? details : { ...details, transaction }
}

/** `value` when it has the shape of an EVM transaction hash, else ''. */
function evmTransactionHash(value: unknown): string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value : ''
}

/** `value` when it has the shape of a Solana transaction signature (64 bytes in base58), else ''. */
function solanaSignature(value: unknown): string {
  return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value) ? value : ''
}

/**
 * Solana's target time per block, in seconds. Skipped slots only make blocks
 * slower, so a wait estimated from it never outlasts the blockhash.
 */
const SOLANA_SECONDS_PER_BLOCK = 0.4

/**
 * The settlement a 503 reports as still pending, or undefined for any other
 * answer. Its transaction is the id the server reported, or ''.
 */
function readPending(
  response: Response,
  http: x402HTTPClient,
  transactionId: (value: unknown) => string,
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
  return { transaction: transactionId(settlement.transaction) }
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
