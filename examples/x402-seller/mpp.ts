/**
 * A custom MPP (Machine Payments Protocol) payment method, `tgbp`, that pays
 * in tGBP on an EVM chain, and the Express glue that lets the x402 seller
 * answer MPP too.
 *
 * Why a custom method: MPP's stock `evm` charge method signs an EIP-3009
 * `transferWithAuthorization`, and tGBP has EIP-2612 `permit` but not
 * EIP-3009. So `tgbp` carries the same signed payment the x402 path uses, an
 * exact-scheme Permit2 transfer plus an EIP-2612 permit for Permit2, and the
 * same x402 facilitator verifies and settles it. The payer needs no ETH and
 * the seller holds no key.
 *
 * Wire shape (https://mpp.dev/protocol.md):
 * - Challenge: `WWW-Authenticate: Payment method="tgbp", intent="charge"`,
 *   whose `request` holds `amount` (base units), `currency` (the token),
 *   `recipient` and `methodDetails`.
 * - Credential: `Authorization: Payment <...>`, whose `payload` holds the x402
 *   exact-scheme `payload` and its `extensions`.
 * - Receipt: `Payment-Receipt`, whose `reference` is the settlement
 *   transaction.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { x402Client, x402HTTPClient } from '@x402/core/client'
import type { FacilitatorClient } from '@x402/core/server'
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types'
import type { ClientEvmSigner } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { declareEip2612GasSponsoringExtension } from '@x402/extensions'
import type { Request as ExpressRequest, NextFunction, RequestHandler, Response } from 'express'
import { Credential, Errors, Expires, Method, Receipt, z } from 'mppx'
import { Mppx } from 'mppx/server'
import { getAddress, isAddressEqual, type PublicClient, type WalletClient } from 'viem'

import type { EvmTokenDeployment } from '../../src/registry/index.js'
import {
  PAYMENT_ALREADY_SETTLED,
  SETTLEMENT_PENDING,
  SETTLEMENT_RETRY_AFTER_SECONDS,
  settleOnce,
} from '../../src/x402/settlement.js'
import {
  MAX_PAYMENT_WINDOW_SECONDS,
  TGBP_EIP712_DOMAIN,
  x402Network,
} from '../../src/x402/token.js'

/** The MPP method id. */
export const TGBP_MPP_METHOD = 'tgbp'

const address = z.string().check(z.regex(/^0x[0-9a-fA-F]{40}$/, 'Invalid address'))
const baseUnits = z.string().check(z.regex(/^[1-9]\d*$/, 'Invalid amount'))

/** The `tgbp` charge method: its request and credential payload schemas. */
export const tgbpCharge = Method.from({
  name: TGBP_MPP_METHOD,
  intent: 'charge',
  schema: {
    request: z.object({
      /** The price in the token's base units. */
      amount: baseUnits,
      /** The tGBP token contract. */
      currency: address,
      /** The address that receives the payment. */
      recipient: address,
      description: z.optional(z.string()),
      methodDetails: z.object({
        chainId: z.number(),
        decimals: z.number(),
        /** The token's EIP-712 domain, which the payer signs the permit under. */
        name: z.string(),
        version: z.string(),
        /** How long the signed payment stays valid, in seconds. */
        maxTimeoutSeconds: z.number(),
      }),
    }),
    credential: {
      payload: z.object({
        /** The x402 exact-scheme Permit2 payload. */
        payload: z.record(z.string(), z.unknown()),
        /** The x402 extensions, such as the EIP-2612 permit for gas sponsoring. */
        extensions: z.optional(z.record(z.string(), z.unknown())),
      }),
    },
  },
})

type TgbpChargeRequest = z.output<(typeof tgbpCharge)['schema']['request']>

/** The x402 requirement a `tgbp` charge request stands for. */
export function toRequirements(request: TgbpChargeRequest): PaymentRequirements {
  const { chainId, name, version, maxTimeoutSeconds } = request.methodDetails
  return {
    scheme: 'exact',
    network: `eip155:${chainId}`,
    asset: getAddress(request.currency),
    amount: request.amount,
    payTo: getAddress(request.recipient),
    maxTimeoutSeconds,
    extra: { name, version, assetTransferMethod: 'permit2' },
  }
}

/**
 * Set while `mppAlongsideX402` handles one MPP request. mppx turns every
 * error thrown in `verify` into a 402, so `verify` marks a pending settlement
 * here and the middleware answers 503 instead: a 402 asks the buyer to pay
 * again while the first payment may still land.
 */
const settlementState = new AsyncLocalStorage<{ pending: boolean; transaction: string }>()

// A challenge outlives its payment window by this much, as settleOnce keeps its
// record, so a buyer can still retry a pending payment with the same credential.
const CHALLENGE_GRACE_SECONDS = 600

/**
 * The server side of `tgbp`: verifies a credential with the facilitator, then
 * settles it, before the route runs. Only `mppAlongsideX402` uses it, because
 * only that middleware turns a pending settlement into 503.
 *
 * A payment that already bought a response is refused as a replayed
 * credential, which the mppx client treats as final; any other refusal is a
 * failed verification, which the mppx client answers with a new payment.
 */
function tgbpMppServerMethod(facilitator: FacilitatorClient) {
  return Method.toServer(tgbpCharge, {
    async verify({ credential }) {
      const requirements = toRequirements(credential.challenge.request)
      const payment: PaymentPayload = {
        x402Version: 2,
        // The seller's terms, from the challenge it signed; the credential cannot replace them.
        accepted: requirements,
        payload: credential.payload.payload,
        ...(credential.payload.extensions === undefined
          ? {}
          : { extensions: credential.payload.extensions }),
      }
      const verified = await facilitator.verify(payment, requirements)
      if (!verified.isValid && verified.invalidReason === PAYMENT_ALREADY_SETTLED) {
        throw new Errors.CredentialReplayedError({ reason: PAYMENT_ALREADY_SETTLED })
      }
      if (!verified.isValid) {
        throw new Errors.VerificationFailedError({
          reason: verified.invalidReason ?? verified.invalidMessage ?? 'payment refused',
        })
      }
      const settled = await facilitator.settle(payment, requirements)
      if (!settled.success && settled.errorReason === SETTLEMENT_PENDING) {
        const state = settlementState.getStore()
        // Outside the middleware a pending payment would go out as a 402, which asks for a second payment.
        if (state === undefined)
          throw new Error('a tgbp settlement is pending outside mppAlongsideX402')
        state.pending = true
        state.transaction = settled.transaction
        throw new Errors.VerificationFailedError({ reason: SETTLEMENT_PENDING })
      }
      if (!settled.success && settled.errorReason === PAYMENT_ALREADY_SETTLED) {
        throw new Errors.CredentialReplayedError({ reason: PAYMENT_ALREADY_SETTLED })
      }
      if (!settled.success) {
        throw new Errors.VerificationFailedError({
          reason: settled.errorReason ?? settled.errorMessage ?? 'settlement failed',
        })
      }
      return Receipt.from({
        method: TGBP_MPP_METHOD,
        reference: settled.transaction,
        status: 'success',
        timestamp: new Date().toISOString(),
      })
    },
  })
}

export interface TgbpMppRoute {
  /** The price in the token's base units. */
  amount: bigint
  payTo: string
  description?: string
  /** How long a signed payment stays valid. Defaults to 300 seconds, at most 600. */
  maxTimeoutSeconds?: number
}

export interface MppAlongsideX402Options {
  token: EvmTokenDeployment
  /**
   * Verifies and settles payments. The middleware wraps it with `settleOnce`;
   * pass the x402 middleware the same wrapped facilitator, so a payment that
   * bought a response over one protocol is refused over the other.
   */
  facilitator: FacilitatorClient
  /** Paid routes, keyed like `'GET /quote'`, priced as the x402 routes are. */
  routes: Record<string, TgbpMppRoute>
  /** Binds each challenge to its contents. Defaults to a random key per process. */
  secretKey?: string
  /** The x402 middleware for the same routes. */
  x402: RequestHandler
}

/** `METHOD /path`, matched the way Express matches by default: any case, trailing slash optional. */
function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path.toLowerCase().replace(/\/+$/, '') || '/'}`
}

function toFetchRequest(req: ExpressRequest): globalThis.Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value)
    else if (Array.isArray(value)) for (const one of value) headers.append(name, one)
  }
  const url = `${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl}`
  return new globalThis.Request(url, { method: req.method, headers })
}

async function sendFetchResponse(res: Response, response: globalThis.Response): Promise<void> {
  res.status(response.status)
  response.headers.forEach((value, name) => {
    res.append(name, value)
  })
  res.send(Buffer.from(await response.arrayBuffer()))
}

/**
 * Express middleware that serves MPP next to x402 on the same paid routes.
 *
 * - An unpaid request gets the x402 middleware's 402, which also carries an
 *   MPP `WWW-Authenticate: Payment` challenge for the `tgbp` method.
 * - A request with `Authorization: Payment` is an MPP payment. The payment
 *   settles before the route runs; the route's answer carries
 *   `Payment-Receipt`. A refused or replayed credential gets 402 and a fresh
 *   challenge; a pending settlement gets 503 with `Retry-After`.
 * - Anything else goes to the x402 middleware, unchanged.
 *
 * Over MPP the buyer has paid before the route runs, so a route that fails
 * afterwards keeps the payment and sends no response, and a retry of the
 * credential is refused. Keep paid routes simple enough not to fail.
 */
export function mppAlongsideX402({
  token,
  facilitator,
  routes,
  secretKey = randomBytes(32).toString('hex'),
  x402,
}: MppAlongsideX402Options): RequestHandler {
  const mppx = Mppx.create({ methods: [tgbpMppServerMethod(settleOnce(facilitator))], secretKey })
  const charges = new Map<string, () => ReturnType<typeof mppx.charge>>()
  for (const [route, { amount, payTo, description, maxTimeoutSeconds = 300 }] of Object.entries(
    routes,
  )) {
    const [method, path] = route.split(' ')
    if (method === undefined || path === undefined) {
      throw new TypeError(`${route}: key routes like 'GET /quote'`)
    }
    if (
      !Number.isInteger(maxTimeoutSeconds) ||
      maxTimeoutSeconds <= 0 ||
      maxTimeoutSeconds > MAX_PAYMENT_WINDOW_SECONDS
    ) {
      throw new RangeError(
        `${route}: maxTimeoutSeconds must be a whole number from 1 to ${MAX_PAYMENT_WINDOW_SECONDS}`,
      )
    }
    if (amount <= 0n) throw new RangeError(`${route}: amount must be greater than zero`)
    // Built per request: the challenge's expiry is a fixed time, counted from when it is issued.
    charges.set(routeKey(method, path), () =>
      mppx.charge({
        amount: amount.toString(),
        currency: token.address,
        recipient: getAddress(payTo),
        ...(description === undefined ? {} : { description }),
        methodDetails: {
          chainId: token.chainId,
          decimals: token.decimals,
          ...TGBP_EIP712_DOMAIN,
          maxTimeoutSeconds,
        },
        expires: Expires.seconds(maxTimeoutSeconds + CHALLENGE_GRACE_SECONDS),
      }),
    )
  }
  // The x402 middleware is async; a rejection goes to Express, not to the process.
  const toX402 = (req: ExpressRequest, res: Response, next: NextFunction) => {
    Promise.resolve(x402(req, res, next)).catch(next)
  }

  return (req, res, next: NextFunction) => {
    const charge = charges.get(routeKey(req.method, req.path))
    if (charge === undefined) {
      toX402(req, res, next)
      return
    }
    const authorization = req.get('authorization')
    const paysOverMpp = authorization !== undefined && /^payment\s/i.test(authorization)
    if (!paysOverMpp && req.get('payment-signature') !== undefined) {
      toX402(req, res, next)
      return
    }
    const state = { pending: false, transaction: '' }
    settlementState
      .run(state, () => charge()(toFetchRequest(req)))
      .then(async (result) => {
        if (result.status === 402) {
          if (state.pending) {
            console.error('tGBP MPP: settlement pending; the buyer should retry', {
              route: routeKey(req.method, req.path),
              transaction: state.transaction,
            })
            res
              .status(503)
              .set('Retry-After', String(SETTLEMENT_RETRY_AFTER_SECONDS))
              .json({ error: SETTLEMENT_PENDING })
            return
          }
          if (paysOverMpp) {
            await sendFetchResponse(res, result.challenge)
            return
          }
          // Unpaid: offer MPP next to the x402 terms in one 402.
          const challenge = result.challenge.headers.get('www-authenticate')
          if (challenge !== null) res.setHeader('WWW-Authenticate', challenge)
          toX402(req, res, next)
          return
        }
        const receipt = result.withReceipt(new globalThis.Response(null)).headers
        const header = receipt.get('payment-receipt')
        if (header !== null) res.setHeader('Payment-Receipt', header)
        res.setHeader('Cache-Control', 'private')
        next()
      })
      .catch(next)
  }
}

export interface TgbpMppClientOptions {
  publicClient: PublicClient
  walletClient: WalletClient
  token: EvmTokenDeployment
  /** The most one payment may cost, in the token's base units. */
  maxAmount: bigint
}

/**
 * The client side of `tgbp`: signs the Permit2 payment (and the EIP-2612
 * permit for Permit2) that a `tgbp` challenge asks for. Pass it to
 * `Mppx.create({ methods: [...] })` from `mppx/client`.
 *
 * It refuses a challenge for another token or chain, or one above
 * `maxAmount`. It has no spend policy: an agent should pay through its own.
 */
export function tgbpMppClientMethod({
  publicClient,
  walletClient,
  token,
  maxAmount,
}: TgbpMppClientOptions) {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  const network = x402Network(token)
  const signer: ClientEvmSigner = {
    address: account.address,
    signTypedData: (message) => walletClient.signTypedData({ account, ...message } as never),
    readContract: (args) => publicClient.readContract(args as never),
  }
  const http = new x402HTTPClient(
    new x402Client().register(network, new ExactEvmScheme(signer)).setSpendControls({
      allowedAssets: [{ network, asset: token.address, maxAmountPerPayment: maxAmount.toString() }],
    }),
  )
  return Method.toClient(tgbpCharge, {
    async createCredential({ challenge }) {
      const requirements = toRequirements(challenge.request)
      if (
        requirements.network !== network ||
        !isAddressEqual(requirements.asset as `0x${string}`, token.address)
      ) {
        throw new Error(
          `the challenge asks for ${requirements.asset} on ${requirements.network}, not tGBP`,
        )
      }
      if (BigInt(requirements.amount) > maxAmount) {
        throw new Error(`the challenge asks ${requirements.amount} base units, above ${maxAmount}`)
      }
      const window = requirements.maxTimeoutSeconds
      if (!Number.isInteger(window) || window <= 0 || window > MAX_PAYMENT_WINDOW_SECONDS) {
        throw new Error(
          `the challenge asks for a ${window}s payment window; the limit is ${MAX_PAYMENT_WINDOW_SECONDS}s`,
        )
      }
      const paymentRequired: PaymentRequired = {
        x402Version: 2,
        resource: { url: challenge.realm },
        accepts: [requirements],
        extensions: declareEip2612GasSponsoringExtension(),
      }
      const payment = await http.createPaymentPayload(paymentRequired)
      return Credential.serialize({
        challenge,
        payload: {
          payload: payment.payload,
          ...(payment.extensions === undefined ? {} : { extensions: payment.extensions }),
        },
        source: `did:pkh:eip155:${token.chainId}:${account.address}`,
      })
    },
  })
}

/**
 * Wraps a fetch so a paid MPP request answered 503 with `Retry-After` is sent
 * again with the same credential, until the settlement confirms or fails.
 * Pass it to `Mppx.create({ fetch })`: calling the mppx fetch again instead
 * starts over, and signs a second payment while the first may still land.
 */
export function retryPendingMpp(
  fetchFn: typeof globalThis.fetch = globalThis.fetch,
  attempts = 30,
): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new globalThis.Request(input, init)
    const paid = /^payment\s/i.test(request.headers.get('authorization') ?? '')
    let response = await fetchFn(request.clone())
    for (let attempt = 1; paid && response.status === 503 && attempt < attempts; attempt++) {
      const wait = Number(response.headers.get('retry-after'))
      if (!Number.isFinite(wait) || wait < 0) break
      await response.body?.cancel()
      await new Promise((resolve) => setTimeout(resolve, wait * 1000))
      response = await fetchFn(request.clone())
    }
    return response
  }
}
