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
import { Credential, Errors, Method, Receipt, z } from 'mppx'
import { Mppx } from 'mppx/server'
import { getAddress, isAddressEqual, type PublicClient, type WalletClient } from 'viem'

import type { EvmTokenDeployment } from '../../src/registry/index.js'
import {
  PAYMENT_ALREADY_SETTLED,
  SETTLEMENT_PENDING,
  SETTLEMENT_RETRY_AFTER_SECONDS,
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
const settlementState = new AsyncLocalStorage<{ pending: boolean }>()

/**
 * The server side of `tgbp`: verifies a credential with the facilitator, then
 * settles it, before the route runs.
 *
 * Pass the same `settleOnce` facilitator the x402 middleware uses, so a
 * payment that bought a response over one protocol is refused over the other.
 * A pending settlement is refused here too; `mppAlongsideX402` answers it
 * with 503 and `Retry-After`, and the buyer retries with the same credential.
 */
export function tgbpMppServerMethod(facilitator: FacilitatorClient) {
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
      if (!verified.isValid) {
        throw new Errors.VerificationFailedError({
          reason: verified.invalidReason ?? verified.invalidMessage ?? 'payment refused',
        })
      }
      const settled = await facilitator.settle(payment, requirements)
      if (!settled.success && settled.errorReason === SETTLEMENT_PENDING) {
        const state = settlementState.getStore()
        if (state !== undefined) state.pending = true
        throw new Errors.VerificationFailedError({ reason: SETTLEMENT_PENDING })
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
  /** The `settleOnce` facilitator the x402 middleware also uses. */
  facilitator: FacilitatorClient
  /** Paid routes, keyed like `'GET /quote'`, priced as the x402 routes are. */
  routes: Record<string, TgbpMppRoute>
  /** Binds each challenge to its contents. Defaults to a random key per process. */
  secretKey?: string
  /** The x402 middleware for the same routes. */
  x402: RequestHandler
}

function routeKey(req: ExpressRequest): string {
  return `${req.method.toUpperCase()} ${req.path}`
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
 */
export function mppAlongsideX402({
  token,
  facilitator,
  routes,
  secretKey = randomBytes(32).toString('hex'),
  x402,
}: MppAlongsideX402Options): RequestHandler {
  const mppx = Mppx.create({ methods: [tgbpMppServerMethod(facilitator)], secretKey })
  const charges = new Map<string, ReturnType<typeof mppx.charge>>()
  for (const [route, { amount, payTo, description, maxTimeoutSeconds = 300 }] of Object.entries(
    routes,
  )) {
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
    charges.set(
      route,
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
      }),
    )
  }

  return (req, res, next: NextFunction) => {
    const charge = charges.get(routeKey(req))
    if (charge === undefined) {
      x402(req, res, next)
      return
    }
    const authorization = req.get('authorization')
    const paysOverMpp = authorization !== undefined && /^payment\s/i.test(authorization)
    if (!paysOverMpp && req.get('payment-signature') !== undefined) {
      x402(req, res, next)
      return
    }
    const state = { pending: false }
    settlementState
      .run(state, () => charge(toFetchRequest(req)))
      .then(async (result) => {
        if (result.status === 402) {
          if (state.pending) {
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
          x402(req, res, next)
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
      if (requirements.maxTimeoutSeconds > MAX_PAYMENT_WINDOW_SECONDS) {
        throw new Error(
          `the challenge asks for a ${requirements.maxTimeoutSeconds}s payment window`,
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

export { PAYMENT_ALREADY_SETTLED }
