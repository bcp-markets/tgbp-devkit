/**
 * The booking agent: reads a merchant's checkout and pays its deposit in
 * tGBP. It pays over x402 where the merchant takes it. Where the merchant
 * takes only cards, it buys a single-use card loaded with the exact deposit,
 * paying the card issuer over x402, and pays the merchant with that card.
 *
 * Both routes go through one payment fetch, so the spend guard behind it
 * checks every payment: the domain, the payee, the per-payment cap, the
 * category budget and the daily cap. On the card route the guard sees the card
 * issuer, not the merchant, so the agent itself refuses a card merchant the
 * owner has not approved.
 *
 * A `PAYMENT_UNCONFIRMED` from the payment fetch passes through: the payment
 * may still settle until its `details.deadline`, so calling again before then
 * may pay twice.
 */
import type { createTgbpPaymentFetch } from '../../src/x402/client.js'
import type { SandboxCard } from './card-issuer.js'
import type { Booking, Checkout, PaymentMethod } from './merchants.js'

export type PaymentFetch = ReturnType<typeof createTgbpPaymentFetch>

export interface BookDepositOptions {
  /** The merchant's checkout, e.g. `https://restaurant.example/checkout`. */
  checkoutUrl: string
  party: number
  pay: PaymentFetch
  /** The card issuer's origin, for merchants that take only cards. */
  cardIssuerUrl: string
  /** The merchant origins the owner approved for card payments. Any other card-only site is refused. */
  cardMerchants: readonly string[]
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
  cardMerchants,
  fetch = globalThis.fetch,
}: BookDepositOptions): Promise<BookedDeposit> {
  const url = new URL(checkoutUrl)
  url.searchParams.set('party', String(party))
  const merchant = url.origin
  const checkout = (await json(await fetch(url, { redirect: 'error' }))) as Checkout
  const pence = checkout.deposit?.pence
  if (!Number.isSafeInteger(pence) || pence <= 0) {
    throw new Error(`${merchant} names no deposit in whole pence`)
  }
  const reason = `${checkout.merchant}: ${checkout.deposit.description}`
  /** A payment URL on another origin than the checkout is refused: the agent pays only the site it was sent to. */
  const onCheckoutOrigin = (method: PaymentMethod) => {
    if (new URL(method.url).origin !== merchant) {
      throw new Error(`${merchant}'s checkout points its ${method.type} payment at another site`)
    }
    return method.url
  }

  const x402 = checkout.methods?.find((method) => method.type === 'x402')
  if (x402) {
    // The merchant's checkout sets the price; maxPence holds the paid route to it, and the
    // spend guard's caps bound it.
    const { response, settlement } = await pay(onCheckoutOrigin(x402), undefined, {
      reason,
      maxPence: pence,
    })
    const transaction = settlement?.transaction
    return {
      booking: (await paidJson(response, transaction, `${merchant} was paid`)) as Booking,
      route: 'x402',
      transaction,
    }
  }

  const card = checkout.methods?.find((method) => method.type === 'card')
  if (!card) throw new Error(`${merchant} takes neither x402 nor cards`)
  const chargeUrl = onCheckoutOrigin(card)
  if (!cardMerchants.some((approved) => new URL(approved).origin === merchant)) {
    throw new Error(`${merchant} is not a merchant the owner approved for card payments`)
  }
  const cardUrl = new URL(`/cards/${pence}`, cardIssuerUrl)
  cardUrl.searchParams.set('merchant', merchant)
  const bought = await pay(
    cardUrl.toString(),
    { method: 'POST' },
    { reason: `single-use card to pay ${merchant}, ${reason}`, maxPence: pence },
  )
  const transaction = bought.settlement?.transaction
  const issued = (await paidJson(
    bought.response,
    transaction,
    `the card issuer was paid ${pence}p`,
  )) as SandboxCard
  if (issued.limitPence !== pence || issued.merchant !== merchant) {
    throw new Error(
      `the card issuer returned a card for ${issued.limitPence}p at ${issued.merchant}, ` +
        `not ${pence}p at ${merchant}; settlement ${transaction}`,
    )
  }
  const { number, expiry, cvc } = issued
  const loaded = `card ending ${number.slice(-4)}, loaded with ${pence}p by settlement ${transaction}`
  let charged: Response
  try {
    charged = await fetch(chargeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ card: { number, expiry, cvc } }),
      redirect: 'error',
    })
  } catch (error) {
    // The card is paid for and may be unused: name it, so the owner can reconcile the load.
    throw new Error(`could not reach ${merchant} to charge ${loaded}`, { cause: error })
  }
  if (!charged.ok) {
    throw new Error(
      `${merchant} declined ${loaded}: ${charged.status} ${await charged.text().catch(() => '')}`,
    )
  }
  return {
    booking: (await paidJson(charged, transaction, `${merchant} charged ${loaded}`)) as Booking,
    route: 'card',
    transaction,
    cardLast4: number.slice(-4),
  }
}

/**
 * Reads the JSON a paid request returned; a failure names what was already paid. With no
 * settlement, the site never asked for payment, so nothing was paid.
 */
async function paidJson(
  response: Response,
  transaction: string | undefined,
  paid: string,
): Promise<unknown> {
  try {
    return await json(response)
  } catch (error) {
    const message =
      transaction === undefined
        ? `${response.url} answered ${response.status} without asking for payment; nothing was paid`
        : `${paid} by settlement ${transaction}, but the answer was not usable`
    throw new Error(message, { cause: error })
  }
}

async function json(response: Response): Promise<unknown> {
  const body = await response.text()
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}: ${body}`)
  return JSON.parse(body)
}
