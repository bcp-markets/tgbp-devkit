/**
 * Two sandbox merchants that take booking deposits: a restaurant that takes
 * x402 in tGBP, and an event venue that takes only cards. Each publishes a
 * checkout at `GET /checkout?party=<n>` that names the deposit and the ways
 * to pay it, so the agent can choose its route.
 */
import { createHash } from 'node:crypto'
import express from 'express'

import type { EvmTokenDeployment } from '../../src/registry/index.js'
import { type TgbpPaymentMiddlewareOptions, tgbpPaymentMiddleware } from '../../src/x402/server.js'
import type { ChargeResult, Sale, SandboxCard } from './card-issuer.js'

/** What `GET /checkout?party=<n>` returns. */
export interface Checkout {
  merchant: string
  party: number
  deposit: { pence: number; description: string }
  /** The ways the merchant takes the deposit, at the URLs given. */
  methods: PaymentMethod[]
}

export type PaymentMethod =
  /** `GET url` with an x402 payment in tGBP. */
  | { type: 'x402'; url: string }
  /** `POST url` with JSON `{ card: { number, expiry, cvc } }`. */
  | { type: 'card'; url: string }

/** A confirmed booking, as either merchant returns it. */
export interface Booking {
  booked: true
  merchant: string
  party: number
  reference: string
  depositPence: number
}

export interface RestaurantOptions {
  name: string
  /** The address that receives each deposit. */
  payTo: string
  perPersonPence: number
  /** The largest party the restaurant books. Each size gets its own paid route. */
  maxParty: number
  /** Defaults to tGBP on Base Sepolia. */
  token?: EvmTokenDeployment
  /** Defaults to the x402.org facilitator. */
  facilitator?: TgbpPaymentMiddlewareOptions['facilitator']
}

/** A restaurant that takes its deposit over x402: `GET /deposit/<party>` is the paid route. */
export function restaurantApp({
  name,
  payTo,
  perPersonPence,
  maxParty,
  token,
  facilitator,
}: RestaurantOptions): express.Express {
  const routes = Object.fromEntries(
    parties(maxParty).map((party) => [
      `GET /deposit/${party}`,
      { pence: party * perPersonPence, payTo, description: `${name}: deposit for ${party}` },
    ]),
  )
  const app = express()
  app.get('/checkout', (req, res) => {
    const party = partyOf(req.query.party, maxParty)
    if (party === undefined) {
      res.status(400).json({ error: `party must be 1 to ${maxParty}` })
      return
    }
    const checkout: Checkout = {
      merchant: name,
      party,
      deposit: { pence: party * perPersonPence, description: `Table for ${party}` },
      methods: [{ type: 'x402', url: `${origin(req)}/deposit/${party}` }],
    }
    res.json(checkout)
  })
  app.use(
    tgbpPaymentMiddleware({
      routes,
      ...(token === undefined ? {} : { token }),
      ...(facilitator === undefined ? {} : { facilitator }),
    }),
  )
  // One handler per priced route, at the exact path the middleware prices: a parameter
  // route would also answer spellings it does not price, such as /deposit/02, unpaid.
  for (const party of parties(maxParty))
    app.get(`/deposit/${party}`, (req, res) => book(party, req, res))

  function book(party: number, req: express.Request, res: express.Response): void {
    // Express answers HEAD from a GET handler. The middleware prices HEAD like GET, so a
    // paid HEAD gets here: it books nothing, and the 4xx leaves the payment unsettled.
    if (req.method !== 'GET') {
      res.status(405).set('Allow', 'GET').json({ error: 'use GET' })
      return
    }
    // The middleware runs this again when the buyer retries a pending settlement, so the
    // reference comes from the payment: a retry confirms the same booking.
    const payment = req.get('PAYMENT-SIGNATURE')
    if (!payment) {
      // The middleware lets no unpaid request through; a 5xx cancels any settlement.
      res.status(500).json({ error: 'paid route reached without a payment' })
      return
    }
    const booking: Booking = {
      booked: true,
      merchant: name,
      party,
      reference: referenceFor(payment),
      depositPence: party * perPersonPence,
    }
    res.json(booking)
  }
  return app
}

export interface VenueOptions {
  name: string
  perPersonPence: number
  maxParty: number
  /** The card issuer's charge, standing in for the card network. */
  charge: (card: Pick<SandboxCard, 'number' | 'expiry' | 'cvc'>, sale: Sale) => ChargeResult
}

/** An event venue that takes its deposit by card only: `POST /deposit/<party>`. */
export function venueApp({
  name,
  perPersonPence,
  maxParty,
  charge,
}: VenueOptions): express.Express {
  const app = express()
  app.get('/checkout', (req, res) => {
    const party = partyOf(req.query.party, maxParty)
    if (party === undefined) {
      res.status(400).json({ error: `party must be 1 to ${maxParty}` })
      return
    }
    const checkout: Checkout = {
      merchant: name,
      party,
      deposit: { pence: party * perPersonPence, description: `${party} event tickets` },
      methods: [{ type: 'card', url: `${origin(req)}/deposit/${party}` }],
    }
    res.json(checkout)
  })
  app.post('/deposit/:party', express.json(), (req, res) => {
    const party = partyOf(req.params.party, maxParty)
    const card = (req.body as { card?: Partial<SandboxCard> } | undefined)?.card
    if (party === undefined || !card?.number || !card.expiry || !card.cvc) {
      res.status(400).json({ error: 'post { card: { number, expiry, cvc } } to /deposit/<party>' })
      return
    }
    const depositPence = party * perPersonPence
    const result = charge(
      { number: card.number, expiry: card.expiry, cvc: card.cvc },
      { merchant: origin(req), pence: depositPence },
    )
    if (!result.approved) {
      res.status(402).json({ declined: true, reason: result.reason })
      return
    }
    const booking: Booking = {
      booked: true,
      merchant: name,
      party,
      reference: referenceFor(result.authorization),
      depositPence,
    }
    res.json(booking)
  })
  return app
}

function parties(maxParty: number): number[] {
  return Array.from({ length: maxParty }, (_, i) => i + 1)
}

function partyOf(value: unknown, maxParty: number): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const party = Number(value)
  return party >= 1 && party <= maxParty ? party : undefined
}

function origin(req: express.Request): string {
  return `${req.protocol}://${req.get('host')}`
}

function referenceFor(seed: string): string {
  return `BK-${createHash('sha256').update(seed).digest('hex').slice(0, 8).toUpperCase()}`
}
