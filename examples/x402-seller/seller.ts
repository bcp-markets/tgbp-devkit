/**
 * A paid API that charges 5p of test tGBP per call on Base Sepolia, over x402
 * or MPP (the Machine Payments Protocol), and a metered x402 route that
 * charges 1p per row it returns, up to 5p a call. The x402 demo's buyer pays
 * this seller.
 *
 *   pnpm x402:seller --pay-to <address>      # listens on port 4021
 *   pnpm x402:seller --pay-to <address> --port 8080
 *
 * The seller holds no key: the facilitator settles each payment to `--pay-to`.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { HTTPFacilitatorClient } from '@x402/core/server'
import express from 'express'
import { getAddress, isAddress } from 'viem'
import {
  penceToBaseUnits,
  setTgbpUsage,
  TGBP_BASE_SEPOLIA,
  type TgbpPaymentMiddlewareOptions,
  tgbpPaymentMiddleware,
  X402_ORG_FACILITATOR_URL,
} from '../../src/x402/server.js'
import { settleOnce } from '../../src/x402/settlement.js'
import { mppAlongsideX402 } from './mpp.js'

/** The price of one quote, in whole pence of tGBP. */
export const QUOTE_PENCE = 5

export interface SellerOptions {
  /** The address that receives each payment. */
  payTo: string
  /** Defaults to tGBP on Base Sepolia. */
  token?: TgbpPaymentMiddlewareOptions['token']
  /** Defaults to the x402.org facilitator. */
  facilitator?: TgbpPaymentMiddlewareOptions['facilitator']
  /**
   * The price of a quote, and the most a metered call costs, in whole pence.
   * Defaults to `QUOTE_PENCE`.
   */
  pence?: number
  /** Binds each MPP challenge to its contents. Defaults to a random key per process. */
  mppSecretKey?: string
}

/**
 * The seller's Express app: `GET /quote` costs 5p (or `pence`) and `GET /health` is free.
 * `GET /metered?rows=N` uses the upto scheme: the buyer signs for at most 5p
 * (or `pence`), and pays 1p for each row it gets, at most that many rows.
 *
 * An unpaid quote gets one 402 that offers x402 terms (`PAYMENT-REQUIRED`)
 * and an MPP challenge (`WWW-Authenticate: Payment`, method `tgbp`). Both
 * protocols settle through one facilitator and share its records, so a
 * payment buys one quote whichever protocol carries it.
 *
 * Over x402 the response goes out only after the payment settles. Over MPP
 * the payment settles before the route runs, and the quote carries a
 * `Payment-Receipt`. While the facilitator reports a settlement pending, the
 * buyer gets 503 with `Retry-After` and retries with the same payment; a
 * payment that has already bought a quote gets 402.
 */
export function sellerApp({
  payTo,
  token = TGBP_BASE_SEPOLIA,
  facilitator,
  pence = QUOTE_PENCE,
  mppSecretKey,
}: SellerOptions): express.Express {
  if (facilitator === undefined && token.network !== 'testnet') {
    throw new TypeError(`tGBP on ${token.chain} is a mainnet token; pass a mainnet facilitator`)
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
      'GET /metered': {
        pence,
        payTo,
        scheme: 'upto',
        description: 'Data rows, 1p each',
        mimeType: 'application/json',
      },
    },
    token,
    facilitator: shared,
  })
  const app = express()
  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })
  app.use(
    mppAlongsideX402({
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
  app.get('/metered', (req, res) => {
    const asked = Number(req.query.rows ?? 1)
    const rows = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, pence) : 1
    // The buyer signed for at most `pence`; it pays for the rows it gets.
    setTgbpUsage(res, rows, token)
    res.json({
      rows: Array.from({ length: rows }, (_, i) => ({ row: i + 1 })),
      paidWith: `${rows}p of ${tgbp}, at most ${pence}p`,
    })
  })
  return app
}

function main(): void {
  const { values } = parseArgs({
    options: { 'pay-to': { type: 'string' }, port: { type: 'string', default: '4021' } },
  })
  const payTo = values['pay-to']
  if (payTo === undefined) throw new Error('pass --pay-to <address>')
  if (!isAddress(payTo)) throw new Error(`--pay-to ${payTo} is not an EVM address`)
  const port = Number(values.port)
  if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
    throw new Error('--port must be 1-65535')
  }
  const mppSecretKey = process.env.MPP_SECRET_KEY
  const server = sellerApp({
    payTo: getAddress(payTo),
    ...(mppSecretKey === undefined ? {} : { mppSecretKey }),
  }).listen(port, '127.0.0.1', () => {
    console.log(
      `Seller listening on http://127.0.0.1:${port}; GET /quote costs 5p over x402 or MPP, GET /metered?rows=N costs Np up to 5p over x402, paid to ${payTo}`,
    )
  })
  server.on('error', (error) => {
    console.error(error)
    process.exitCode = 1
  })
}

// Run as a script, not when the demo imports the app.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
