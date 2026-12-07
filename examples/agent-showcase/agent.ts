/**
 * The booking agent: reads a merchant's checkout and pays its deposit in
 * tGBP. It pays over x402 where the merchant takes it. Where the merchant
 * takes only cards, it buys a single-use card loaded with the exact deposit,
 * paying the card issuer over x402, and pays the merchant with that card.
 *
 * Both routes go through one payment fetch, so the spend guard behind it
 * checks every payment: the domain, the payee, the per-payment cap, the
 * category budget and the daily cap.
 */
import type { createTgbpPaymentFetch } from '../../src/x402/client.js'
import type { SandboxCard } from './card-issuer.js'
import type { Booking, Checkout } from './merchants.js'

export type PaymentFetch = ReturnType<typeof createTgbpPaymentFetch>

export interface BookDepositOptions {
  /** The merchant's checkout, e.g. `https://restaurant.example/checkout`. */
  checkoutUrl: string
  party: number
  pay: PaymentFetch
  /** The card issuer's origin, for merchants that take only cards. */
  cardIssuerUrl: string
  fetch?: typeof globalThis.fetch
}

export interface BookedDeposit {
  booking: Booking
  route: 'x402' | 'card'
  /** The settlement transaction of the tGBP payment: to the merchant, or to the card issuer. */
  transaction: string | undefined
  /** The card's last four digits, on the card route. */
  cardLast4?: string
}

export async function bookDeposit({
  checkoutUrl,
  party,
  pay,
  cardIssuerUrl,
  fetch = globalThis.fetch,
}: BookDepositOptions): Promise<BookedDeposit> {
  const url = new URL(checkoutUrl)
  url.searchParams.set('party', String(party))
  const checkout = (await json(await fetch(url))) as Checkout
  const { pence } = checkout.deposit
  const reason = `${checkout.merchant}: ${checkout.deposit.description}`

  const x402 = checkout.methods.find((method) => method.type === 'x402')
  if (x402) {
    // maxPence holds the merchant to the deposit its checkout named.
    const { response, settlement } = await pay(x402.url, undefined, { reason, maxPence: pence })
    return {
      booking: (await json(response)) as Booking,
      route: 'x402',
      transaction: settlement?.transaction,
    }
  }

  const card = checkout.methods.find((method) => method.type === 'card')
  if (!card) throw new Error(`${checkout.merchant} takes neither x402 nor cards`)
  const merchant = new URL(card.url).origin
  const cardUrl = new URL(`/cards/${pence}`, cardIssuerUrl)
  cardUrl.searchParams.set('merchant', merchant)
  const bought = await pay(
    cardUrl.toString(),
    { method: 'POST' },
    { reason: `single-use card for ${reason}`, maxPence: pence },
  )
  const issued = (await json(bought.response)) as SandboxCard
  const { number, expiry, cvc } = issued
  const charged = await fetch(card.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ card: { number, expiry, cvc } }),
  })
  return {
    booking: (await json(charged)) as Booking,
    route: 'card',
    transaction: bought.settlement?.transaction,
    cardLast4: number.slice(-4),
  }
}

async function json(response: Response): Promise<unknown> {
  const body = await response.text()
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}: ${body}`)
  return JSON.parse(body)
}
