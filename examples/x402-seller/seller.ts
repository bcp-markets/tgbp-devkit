/**
 * A paid API that charges 5p of test tGBP per call on Base Sepolia, over x402
 * or MPP (the Machine Payments Protocol), or on Solana devnet over x402. The
 * x402 demos' buyers pay this seller.
 *
 *   pnpm x402:seller --pay-to <address>      # listens on port 4021
 *   pnpm x402:seller --pay-to <address> --port 8080
 *   pnpm x402:seller --chain solana-devnet --pay-to <Solana wallet with a tGBP token account>
 *
 * The seller holds no key: the facilitator settles each payment to `--pay-to`.
 *
 * On Solana it can also stream: `GET /stream` sells one unit per request in an
 * MPP `session`, paid by vouchers against a deposit the buyer escrows once
 * (see `mpp-session.ts`). Sessions need a seller key, so the command line does
 * not start them; `examples/x402-demo/solana-session.ts` runs one in-process.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { HTTPFacilitatorClient } from '@x402/core/server'
import express from 'express'
import { getAddress, isAddress } from 'viem'
import {
  penceToBaseUnits,
  TGBP_BASE_SEPOLIA,
  TGBP_SOLANA_DEVNET,
  type TgbpPaymentMiddlewareOptions,
  tgbpPaymentMiddleware,
  X402_ORG_FACILITATOR_URL,
} from '../../src/x402/server.js'
import { settleOnce } from '../../src/x402/settlement.js'
import { mppAlongsideX402 } from './mpp.js'
import { type MppSessionOnSolanaOptions, mppSessionOnSolana } from './mpp-session.js'

/** The price of one quote, in whole pence of tGBP. */
export const QUOTE_PENCE = 5

export interface SellerOptions {
  /** The address that receives each payment. */
  payTo: string
  /** Defaults to tGBP on Base Sepolia; `TGBP_SOLANA_DEVNET` charges on Solana devnet. */
  token?: TgbpPaymentMiddlewareOptions['token']
  /** Defaults to the x402.org facilitator. */
  facilitator?: TgbpPaymentMiddlewareOptions['facilitator']
  /** The price of a quote in whole pence. Defaults to `QUOTE_PENCE`. */
  pence?: number
  /** Binds each MPP challenge to its contents. Defaults to a random key per process. */
  mppSecretKey?: string
  /**
   * Sells `GET /stream` in MPP sessions on Solana, one unit per request. Solana only: the
   * seller key pays the open and close transactions' fees and receives each payment.
   */
  session?: Omit<MppSessionOnSolanaOptions, 'token' | 'secretKey'>
}

/**
 * The seller's Express app: `GET /quote` costs 5p (or `pence`) and `GET /health` is free.
 *
 * An unpaid quote gets one 402 that offers x402 terms (`PAYMENT-REQUIRED`)
 * and, on Base, an MPP challenge (`WWW-Authenticate: Payment`, method `tgbp`). Both
 * protocols settle through one facilitator and share its records, so a
 * payment buys one quote whichever protocol carries it.
 *
 * Over x402 the response goes out only after the payment settles. Over MPP
 * the payment settles before the route runs, and the quote carries a
 * `Payment-Receipt`. While the facilitator reports a settlement pending, the
 * buyer gets 503 with `Retry-After` and retries with the same payment; a
 * payment that has already bought a quote gets 402.
 *
 * With `session` on Solana, `GET /stream` sells one unit per request in an MPP
 * `session`, next to the quote's x402 offer; see `mppSessionOnSolana`.
 */
export function sellerApp({
  payTo,
  token = TGBP_BASE_SEPOLIA,
  facilitator,
  pence = QUOTE_PENCE,
  mppSecretKey,
  session,
}: SellerOptions): express.Express {
  if (facilitator === undefined && token.network !== 'testnet') {
    throw new TypeError(`tGBP on ${token.chain} is a mainnet token; pass a mainnet facilitator`)
  }
  if (session !== undefined && token.family !== 'solana') {
    throw new TypeError('MPP sessions run on Solana only; pass a Solana token')
  }
  const tgbp = token.network === 'mainnet' ? 'tGBP' : 'test tGBP'
  const description = 'A sterling quote'
  // One wrapped facilitator for both protocols, so they share its payment records.
  const shared = settleOnce(
    facilitator ?? new HTTPFacilitatorClient({ url: X402_ORG_FACILITATOR_URL }),
  )
  const x402 = tgbpPaymentMiddleware({
    routes: {
      'GET /quote': { pence, payTo, description, mimeType: 'application/json' },
    },
    token,
    facilitator: shared,
  })
  const app = express()
  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })
  if (session !== undefined && token.family === 'solana') {
    app.get(
      '/stream',
      mppSessionOnSolana({
        ...session,
        token,
        ...(mppSecretKey === undefined ? {} : { secretKey: mppSecretKey }),
      }),
    )
  }
  // MPP's tgbp method signs a Permit2 payment, so it runs on Base only.
  app.use(
    token.family === 'solana'
      ? x402
      : mppAlongsideX402({
          token,
          facilitator: shared,
          routes: { 'GET /quote': { amount: penceToBaseUnits(pence, token), payTo, description } },
          ...(mppSecretKey === undefined ? {} : { secretKey: mppSecretKey }),
          x402,
        }),
  )
  app.get('/quote', (_req, res) => {
    res.json({
      quote: 'GBP is the currency of the United Kingdom',
      paidWith: `${pence}p of ${tgbp}`,
    })
  })
  return app
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'pay-to': { type: 'string' },
      port: { type: 'string', default: '4021' },
      chain: { type: 'string', default: 'base-sepolia' },
    },
  })
  const payTo = values['pay-to']
  if (payTo === undefined) throw new Error('pass --pay-to <address>')
  if (values.chain !== 'base-sepolia' && values.chain !== 'solana-devnet') {
    throw new Error('--chain must be base-sepolia or solana-devnet')
  }
  const solana = values.chain === 'solana-devnet'
  if (!solana && !isAddress(payTo)) throw new Error(`--pay-to ${payTo} is not an EVM address`)
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
    throw new Error('--port must be 1-65535')
  }
  const mppSecretKey = process.env.MPP_SECRET_KEY
  const app = solana
    ? sellerApp({ payTo, token: TGBP_SOLANA_DEVNET })
    : sellerApp({
        payTo: getAddress(payTo),
        ...(mppSecretKey === undefined ? {} : { mppSecretKey }),
      })
  const server = app.listen(port, '127.0.0.1', () => {
    console.log(
      `Seller listening on http://127.0.0.1:${port}; GET /quote costs 5p over ${solana ? 'x402' : 'x402 or MPP'}, paid to ${payTo}`,
    )
  })
  server.on('error', (error) => {
    console.error(error)
    process.exitCode = 1
  })
}

// Run as a script, not when the demo imports the app.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
