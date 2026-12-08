import type { FacilitatorClient, RouteConfig } from '@x402/core/server'
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server'
import type {
  AssetAmount,
  PaymentRequirements,
  SchemeNetworkServer,
  SupportedKind,
} from '@x402/core/types'
import { ExactEvmScheme } from '@x402/evm/exact/server'
import { paymentMiddlewareFromHTTPServer } from '@x402/express'
import { declareEip2612GasSponsoringExtension } from '@x402/extensions'
import { getAddress, isAddress, zeroAddress } from 'viem'

import type { TokenDeployment } from '../registry/index.js'
import { isSolanaAddress } from './address.js'
import { ERC7710_METHOD, TgbpExactEvmServerScheme } from './session-key.js'
import { settleOnce, TgbpHTTPResourceServer } from './settlement.js'
import {
  MAX_PAYMENT_WINDOW_SECONDS,
  penceToBaseUnits,
  TGBP_BASE_SEPOLIA,
  TGBP_EIP712_DOMAIN,
  X402_ORG_FACILITATOR_URL,
  x402Network,
} from './token.js'

export {
  PAYMENT_ALREADY_SETTLED,
  SETTLEMENT_PENDING,
  SETTLEMENT_RETRY_AFTER_SECONDS,
} from './settlement.js'
export {
  MAX_PAYMENT_WINDOW_SECONDS,
  penceToBaseUnits,
  TGBP_BASE_SEPOLIA,
  TGBP_EIP712_DOMAIN,
  TGBP_SOLANA_DEVNET,
  X402_ORG_FACILITATOR_URL,
  x402Network,
} from './token.js'

/**
 * An x402 price for `pence` of tGBP, as an explicit token amount.
 *
 * On an EVM chain, tGBP has EIP-2612 `permit` but not EIP-3009, so the price
 * selects the exact scheme's Permit2 transfer method, and carries the EIP-712
 * domain the payer signs the permit under. On Solana the asset is the tGBP
 * SPL mint, and the facilitator adds its fee payer to the terms.
 */
export function tgbpPrice(
  pence: number | bigint,
  token: TokenDeployment = TGBP_BASE_SEPOLIA,
): AssetAmount {
  const amount = penceToBaseUnits(pence, token).toString()
  if (token.family === 'solana') return { asset: token.address, amount, extra: {} }
  return {
    asset: token.address,
    amount,
    extra: { ...TGBP_EIP712_DOMAIN, assetTransferMethod: 'permit2' },
  }
}

export interface TgbpRoutePrice {
  /** Whole pence of tGBP per request. */
  pence: number | bigint
  /** The wallet that receives the payment: an EVM address, or a Solana wallet address (not a token account). */
  payTo: string
  description?: string
  mimeType?: string
  /** How long a signed payment stays valid. Defaults to 300 seconds, at most 600. */
  maxTimeoutSeconds?: number
}

export interface TgbpPaymentMiddlewareOptions {
  /** Paid routes, keyed like `'GET /quote'`. */
  routes: Record<string, TgbpRoutePrice>
  /**
   * Defaults to tGBP on Base Sepolia. `TGBP_SOLANA_DEVNET` charges on Solana
   * devnet.
   */
  token?: TokenDeployment
  /**
   * Verifies and settles payments. Defaults to the x402.org facilitator,
   * which serves testnets only, so a mainnet token needs one passed here.
   * The middleware trusts the facilitator's report that a payment settled.
   */
  facilitator?: FacilitatorClient
  /**
   * Ask the facilitator what it supports when the middleware is created.
   * Defaults to true; a failed call is retried on the next request.
   */
  syncFacilitatorOnStart?: boolean
  /**
   * Also offer each EVM route through the exact scheme's `erc7710` method, which a buyer's
   * session key pays through: the facilitator redeems the buyer's delegation, and the buyer's
   * smart account sends the tGBP. The facilitator must support the method. Defaults to false.
   */
  sessionKeys?: boolean
}

/**
 * Express middleware that answers a paid route with HTTP 402 until the
 * request carries a tGBP payment, then has the facilitator verify and settle
 * it. On an EVM chain the route also offers the `eip2612GasSponsoring`
 * extension: the payer signs an EIP-2612 permit for Permit2, and a facilitator
 * that supports the extension submits it with the payment, so the payer needs
 * no ETH. On Solana the facilitator's fee payer pays the transaction fee, so
 * the payer needs no SOL; the payee must already hold a tGBP token account.
 *
 * The facilitator settles after the route handler succeeds, and the
 * handler's response goes out only once settlement confirms. A handler that
 * answers 4xx or 5xx cancels the settlement. While settlement is pending the
 * route answers 503 with `Retry-After`, and the buyer retries with the same
 * payment, not a new one. The handler runs again on each retry, so a paid
 * route must be safe to run more than once. Each payment settles at most once
 * and buys one response; a settled payment sent again gets 402
 * `payment_already_settled`.
 * The middleware remembers payments in its own process, so run one instance
 * per seller, or send a buyer's retries to the instance that took the payment.
 */
export function tgbpPaymentMiddleware({
  routes,
  token = TGBP_BASE_SEPOLIA,
  facilitator,
  syncFacilitatorOnStart = true,
  sessionKeys = false,
}: TgbpPaymentMiddlewareOptions) {
  if (sessionKeys && token.family !== 'evm') {
    throw new TypeError('session keys pay on an EVM chain only')
  }
  if (sessionKeys && token.network !== 'testnet') {
    throw new TypeError(`session keys run on testnets only, not ${token.chain}`)
  }
  if (facilitator === undefined && token.network !== 'testnet') {
    throw new TypeError(`tGBP on ${token.chain} is a mainnet token; pass a mainnet facilitator`)
  }
  const network = x402Network(token)
  const config: Record<string, RouteConfig> = {}
  for (const [route, { pence, payTo, description, mimeType, maxTimeoutSeconds }] of Object.entries(
    routes,
  )) {
    const recipient = payee(route, payTo, token)
    const window = maxTimeoutSeconds ?? 300
    if (!Number.isInteger(window) || window <= 0 || window > MAX_PAYMENT_WINDOW_SECONDS) {
      throw new RangeError(
        `${route}: maxTimeoutSeconds must be a whole number from 1 to ${MAX_PAYMENT_WINDOW_SECONDS}`,
      )
    }
    const offer = {
      scheme: 'exact',
      network,
      payTo: recipient,
      price: tgbpPrice(pence, token),
      maxTimeoutSeconds: window,
    } as const
    const sessionOffer = {
      ...offer,
      price: { ...offer.price, extra: { assetTransferMethod: ERC7710_METHOD } },
    }
    config[route] = {
      accepts: sessionKeys ? [offer, sessionOffer] : offer,
      ...(description === undefined ? {} : { description }),
      ...(mimeType === undefined ? {} : { mimeType }),
      ...(token.family === 'evm' ? { extensions: declareEip2612GasSponsoringExtension() } : {}),
    }
  }
  const server = new x402ResourceServer(
    settleOnce(facilitator ?? new HTTPFacilitatorClient({ url: X402_ORG_FACILITATOR_URL })),
  ).register(
    network,
    token.family !== 'evm'
      ? exactSolanaServerScheme()
      : sessionKeys
        ? new TgbpExactEvmServerScheme()
        : new ExactEvmScheme(),
  )
  return paymentMiddlewareFromHTTPServer(
    new TgbpHTTPResourceServer(server, config),
    undefined,
    undefined,
    syncFacilitatorOnStart,
  )
}

/** The route's payee, checked for the token's chain. */
function payee(route: string, payTo: string, token: TokenDeployment): string {
  if (token.family === 'evm') {
    if (!isAddress(payTo) || getAddress(payTo) === zeroAddress) {
      throw new TypeError(`${route}: payTo "${payTo}" is not a usable EVM address`)
    }
    return getAddress(payTo)
  }
  if (!isSolanaAddress(payTo)) {
    throw new TypeError(`${route}: payTo "${payTo}" is not a Solana address`)
  }
  if (payTo === token.address) {
    throw new TypeError(`${route}: payTo is the tGBP mint; pass the payee's wallet address`)
  }
  return payTo
}

/**
 * The x402 exact scheme on Solana, seller side. A route's price is always an
 * explicit tGBP amount, so the scheme passes it through, and it adds the
 * facilitator's fee payer from the facilitator's supported kinds to the
 * terms. It needs no Solana package: the facilitator verifies and submits
 * the transaction.
 */
function exactSolanaServerScheme(): SchemeNetworkServer {
  return {
    scheme: 'exact',
    defaultAssetTransferMethod: 'default',
    paymentFlows: {
      default: { supported: ['authorization', 'upfront'], default: 'authorization' },
    },
    async parsePrice(price) {
      if (typeof price !== 'object' || price === null || !('asset' in price)) {
        throw new TypeError('a Solana tGBP price must be an explicit token amount')
      }
      return { amount: price.amount, asset: price.asset, extra: price.extra ?? {} }
    },
    async enhancePaymentRequirements(
      requirements: PaymentRequirements,
      kind: SupportedKind,
    ): Promise<PaymentRequirements> {
      const feePayer = kind.extra?.feePayer
      if (!isSolanaAddress(feePayer)) {
        throw new TypeError(
          `the facilitator lists exact on ${kind.network} with no Solana fee payer, so it cannot take tGBP payments there`,
        )
      }
      return { ...requirements, extra: { ...requirements.extra, feePayer } }
    },
  }
}
