/**
 * A sandbox single-use virtual card program, funded in tGBP over x402. It
 * stands in for a card issuing partner so the showcase can pay a merchant
 * that takes only cards. No card network is involved: the merchant charges a
 * card by calling `charge` on this issuer, in the same process.
 *
 * The agent buys a card with `POST /cards/<pence>?merchant=<origin>`. The
 * x402 payment loads the card with exactly that amount, and the card is locked
 * to that merchant, to one charge, and to the next 15 minutes.
 */
import { createHash, randomInt } from 'node:crypto'
import express from 'express'

import type { EvmTokenDeployment } from '../../src/registry/index.js'
import { type TgbpPaymentMiddlewareOptions, tgbpPaymentMiddleware } from '../../src/x402/server.js'

/** How long an unused card stays valid. */
export const CARD_LIFETIME_MS = 15 * 60_000

/** What the issuer returns for a paid `POST /cards/<pence>`. */
export interface SandboxCard {
  /** A sandbox card number. The `9999` prefix belongs to no card network. */
  number: string
  /** `MM/YY`. */
  expiry: string
  cvc: string
  /** The one charge the card will pay, in whole pence. */
  limitPence: number
  /** The only merchant origin the card pays, e.g. `https://venue.example`. */
  merchant: string
  /** ISO 8601 time after which the card is declined. */
  expiresAt: string
}

export type ChargeResult =
  | { approved: true; authorization: string }
  | {
      approved: false
      reason: 'unknown_card' | 'already_used' | 'over_limit' | 'wrong_merchant' | 'expired'
    }

export interface CardIssuerOptions {
  /** The address that receives each card's tGBP load. */
  payTo: string
  /** The card loads offered, in whole pence; each gets its own paid route. */
  loadsPence: number[]
  /** Defaults to tGBP on Base Sepolia. */
  token?: EvmTokenDeployment
  /** Defaults to the x402.org facilitator. */
  facilitator?: TgbpPaymentMiddlewareOptions['facilitator']
  /** Clock, for tests. */
  now?: () => Date
}

export interface CardIssuer {
  app: express.Express
  /** What the merchant calls to take a payment from a card. */
  charge(card: Pick<SandboxCard, 'number' | 'expiry' | 'cvc'>, sale: Sale): ChargeResult
}

export interface Sale {
  /** The charging merchant's origin. */
  merchant: string
  pence: number
}

interface IssuedCard extends SandboxCard {
  used: boolean
}

export function cardIssuer({
  payTo,
  loadsPence,
  token,
  facilitator,
  now = () => new Date(),
}: CardIssuerOptions): CardIssuer {
  const cards = new Map<string, IssuedCard>()
  /** Cards by the payment that bought them, so a retried payment gets the same card. */
  const byPayment = new Map<string, IssuedCard>()

  const routes = Object.fromEntries(
    loadsPence.map((pence) => [
      `POST /cards/${pence}`,
      { pence, payTo, description: `A single-use card loaded with ${pence}p` },
    ]),
  )
  const app = express()
  app.use(
    tgbpPaymentMiddleware({
      routes,
      ...(token === undefined ? {} : { token }),
      ...(facilitator === undefined ? {} : { facilitator }),
    }),
  )
  // One handler per priced route, at the exact path the middleware prices: a parameter
  // route would also answer spellings it does not price, such as /cards/3e2, unpaid.
  for (const pence of loadsPence) app.post(`/cards/${pence}`, (req, res) => sell(pence, req, res))

  function sell(pence: number, req: express.Request, res: express.Response): void {
    const merchant = typeof req.query.merchant === 'string' ? req.query.merchant : ''
    if (!isOrigin(merchant)) {
      // A 4xx cancels the settlement, so a bad request pays nothing.
      res.status(400).json({ error: 'pass ?merchant=<origin>' })
      return
    }
    // The middleware runs this again when a buyer retries a pending settlement.
    const payment = req.get('PAYMENT-SIGNATURE')
    if (!payment) {
      // The middleware lets no unpaid request through; a 5xx cancels any settlement.
      res.status(500).json({ error: 'paid route reached without a payment' })
      return
    }
    const key = createHash('sha256').update(`${payment}|${merchant}`).digest('hex')
    let card = byPayment.get(key)
    if (!card) {
      card = issue(pence, merchant)
      byPayment.set(key, card)
      cards.set(card.number, card)
    }
    const { used: _used, ...issued } = card
    res.json(issued)
  }

  function issue(limitPence: number, merchant: string): IssuedCard {
    const expiresAt = new Date(now().getTime() + CARD_LIFETIME_MS)
    const month = String(expiresAt.getUTCMonth() + 1).padStart(2, '0')
    const year = String(expiresAt.getUTCFullYear() % 100).padStart(2, '0')
    let number: string
    do {
      number = `9999${digits(12)}`
    } while (cards.has(number))
    return {
      number,
      expiry: `${month}/${year}`,
      cvc: digits(3),
      limitPence,
      merchant,
      expiresAt: expiresAt.toISOString(),
      used: false,
    }
  }

  function charge(
    presented: Pick<SandboxCard, 'number' | 'expiry' | 'cvc'>,
    sale: Sale,
  ): ChargeResult {
    const card = cards.get(presented.number)
    if (!card || card.expiry !== presented.expiry || card.cvc !== presented.cvc) {
      return { approved: false, reason: 'unknown_card' }
    }
    if (card.used) return { approved: false, reason: 'already_used' }
    if (now().getTime() >= Date.parse(card.expiresAt)) return { approved: false, reason: 'expired' }
    if (card.merchant !== sale.merchant) return { approved: false, reason: 'wrong_merchant' }
    if (!Number.isInteger(sale.pence) || sale.pence <= 0 || sale.pence > card.limitPence) {
      return { approved: false, reason: 'over_limit' }
    }
    card.used = true
    return { approved: true, authorization: `auth_${digits(8)}` }
  }

  return { app, charge }
}

function digits(count: number): string {
  let out = ''
  for (let i = 0; i < count; i++) out += String(randomInt(10))
  return out
}

function isOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}
