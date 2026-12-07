/**
 * The agent payment showcase's merchants, card issuer and booking agent, on a
 * local anvil chain with MockTgbp and a fake facilitator, so no tGBP moves:
 * these tests check the routes the agent takes and what the spend guard refuses.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import {
  type Address,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  type PublicClient,
  type WalletClient,
} from 'viem'
import { foundry } from 'viem/chains'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { bookDeposit, type PaymentFetch } from '../examples/agent-showcase/agent.js'
import { CARD_LIFETIME_MS, cardIssuer } from '../examples/agent-showcase/card-issuer.js'
import { restaurantApp, venueApp } from '../examples/agent-showcase/merchants.js'
import { createSpendGuard, type SpendPolicy } from '../src/agent/index.js'
import { isTgbpKitError } from '../src/errors.js'
import type { EvmTokenDeployment } from '../src/evm/index.js'
import { createTgbpPaymentFetch } from '../src/x402/client.js'
import { TGBP_BASE_SEPOLIA } from '../src/x402/server.js'
import { startAnvil } from './anvil.js'
import { mockTgbpAbi, mockTgbpBytecode } from './fixtures/mock-tgbp.js'
import { fakeFacilitator, SETTLE_HASH, serve } from './x402-fakes.js'

/** anvil on Base Sepolia's chain id, so the kit treats it as a testnet and skips the payee screen. */
const local = { ...foundry, id: TGBP_BASE_SEPOLIA.chainId }
const RESTAURANT_PAY_TO = '0x1111111111111111111111111111111111111111'
const ISSUER_PAY_TO = '0x3333333333333333333333333333333333333333'

describe('bookDeposit', () => {
  let anvil: Awaited<ReturnType<typeof startAnvil>>
  let publicClient: PublicClient
  let payerWallet: WalletClient
  let payer: Address
  let token: EvmTokenDeployment
  let fake: ReturnType<typeof fakeFacilitator>
  let servers: Awaited<ReturnType<typeof serve>>[]
  let restaurant: Awaited<ReturnType<typeof serve>>
  let lookalike: Awaited<ReturnType<typeof serve>>
  let venue: Awaited<ReturnType<typeof serve>>
  let issuerServer: Awaited<ReturnType<typeof serve>>
  let issuer: ReturnType<typeof cardIssuer>
  let dir: string
  let pay: PaymentFetch
  let approvals: string[]

  beforeAll(async () => {
    anvil = await startAnvil({ chainId: local.id })
    const transport = http(anvil.url)
    publicClient = createPublicClient({ chain: local, transport, pollingInterval: 100 })
    // anvil's dev accounts are unlocked, so a JSON-RPC account needs no key in this repo.
    const [first] = await createWalletClient({ chain: local, transport }).getAddresses()
    if (!first) throw new Error('anvil returned no accounts')
    payer = first
    payerWallet = createWalletClient({ chain: local, transport, account: payer })
  })

  afterAll(() => anvil?.stop())

  beforeEach(async () => {
    const hash = await payerWallet.deployContract({
      abi: mockTgbpAbi,
      bytecode: mockTgbpBytecode,
      account: payer,
      chain: local,
    })
    const { contractAddress } = await publicClient.waitForTransactionReceipt({ hash })
    if (!contractAddress) throw new Error('MockTgbp did not deploy')
    token = {
      ...TGBP_BASE_SEPOLIA,
      chain: 'anvil',
      chainId: local.id,
      address: getAddress(contractAddress),
    }
    const minted = await payerWallet.writeContract({
      address: token.address,
      abi: mockTgbpAbi,
      functionName: 'mint',
      args: [payer, 10n * 10n ** 18n],
      account: payer,
      chain: local,
    })
    await publicClient.waitForTransactionReceipt({ hash: minted })

    fake = fakeFacilitator(`eip155:${local.id}`)
    const restaurantOptions = {
      name: 'Harbour Kitchen',
      payTo: RESTAURANT_PAY_TO,
      perPersonPence: 200,
      maxParty: 8,
      token,
      facilitator: fake.facilitator,
    }
    issuer = cardIssuer({
      payTo: ISSUER_PAY_TO,
      loadsPence: [300],
      token,
      facilitator: fake.facilitator,
    })
    restaurant = await serve(restaurantApp(restaurantOptions))
    lookalike = await serve(restaurantApp(restaurantOptions))
    venue = await serve(
      venueApp({ name: 'Northside Live', perPersonPence: 300, maxParty: 8, charge: issuer.charge }),
    )
    issuerServer = await serve(issuer.app)
    servers = [restaurant, lookalike, venue, issuerServer]

    dir = await mkdtemp(join(tmpdir(), 'tgbp-showcase-'))
    const policy: SpendPolicy = {
      version: 1,
      expiresAt: '2099-01-01T00:00:00Z',
      actions: ['x402'],
      chains: ['anvil'],
      destinations: [RESTAURANT_PAY_TO, ISSUER_PAY_TO],
      perTransferCap: '5.00',
      dailyCap: '10.00',
      redemptionApprovalAbove: '0',
      x402: {
        services: [
          { match: restaurant.url, category: 'dining' },
          { match: issuerServer.url, category: 'cards' },
        ],
        categoryBudgets: { dining: '5.00', cards: '5.00' },
        paymentsPerMinute: 10,
      },
    }
    approvals = []
    const guard = createSpendGuard({
      policy,
      ledgerPath: join(dir, 'ledger.jsonl'),
      approver: async (request) => {
        if (request.action === 'x402') approvals.push(request.service)
        return true
      },
    })
    pay = createTgbpPaymentFetch({
      publicClient,
      walletClient: payerWallet,
      token,
      maxPencePerRequest: 1000,
      guard,
    })
  })

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()))
    await rm(dir, { recursive: true, force: true })
  })

  const book = (checkoutUrl: string, party: number, cardMerchants = [venue.url]) =>
    bookDeposit({
      checkoutUrl: `${checkoutUrl}/checkout`,
      party,
      pay,
      cardIssuerUrl: issuerServer.url,
      cardMerchants,
    })

  it('pays a merchant that takes x402 straight from the wallet', async () => {
    const booked = await book(restaurant.url, 2)

    expect(booked).toMatchObject({
      route: 'x402',
      transaction: SETTLE_HASH,
      booking: { booked: true, merchant: 'Harbour Kitchen', party: 2, depositPence: 400 },
    })
    expect(booked.booking.reference).toMatch(/^BK-[0-9A-F]{8}$/)
    expect(fake.calls.settle).toHaveLength(1)
    expect(fake.calls.settle[0]?.accepted).toMatchObject({
      payTo: RESTAURANT_PAY_TO,
      amount: (4n * 10n ** 18n).toString(),
    })
    expect(approvals).toEqual([restaurant.url])
  })

  it('pays a card-only merchant with a single-use card bought for the exact deposit', async () => {
    const booked = await book(venue.url, 1)

    expect(booked).toMatchObject({
      route: 'card',
      transaction: SETTLE_HASH,
      booking: { booked: true, merchant: 'Northside Live', party: 1, depositPence: 300 },
    })
    expect(booked.cardLast4).toMatch(/^\d{4}$/)
    // The tGBP went to the card issuer, for exactly the deposit.
    expect(fake.calls.settle).toHaveLength(1)
    expect(fake.calls.settle[0]?.accepted).toMatchObject({
      payTo: ISSUER_PAY_TO,
      amount: (3n * 10n ** 18n).toString(),
    })
    expect(approvals).toEqual([issuerServer.url])
  })

  it('refuses a deposit over the per-payment cap before anything is signed', async () => {
    const refusal = await book(restaurant.url, 3).catch((error: unknown) => error)

    expect(isTgbpKitError(refusal) && refusal.code).toBe('SPEND_POLICY_DENIED')
    expect(isTgbpKitError(refusal) && refusal.details?.rule).toBe('perTransferCap')
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('refuses a booking site the owner never approved, though it pays an allowed payee', async () => {
    const refusal = await book(lookalike.url, 2).catch((error: unknown) => error)

    expect(isTgbpKitError(refusal) && refusal.details?.rule).toBe('services')
    expect(fake.calls.verify).toHaveLength(0)
    expect(approvals).toEqual([])
  })

  it('refuses to buy a card for a card-only merchant once the cards budget is spent', async () => {
    await book(venue.url, 1)
    // £3 spent of the £5 cards budget: a second £3 card is over it.
    const refusal = await book(venue.url, 1).catch((error: unknown) => error)

    expect(isTgbpKitError(refusal) && refusal.details?.rule).toBe('categoryBudgets')
    expect(fake.calls.settle).toHaveLength(1)
  })

  it('refuses a checkout that points its payment at another site, and pays nothing', async () => {
    const app = express()
    // An approved service's paid route, named by a checkout on a site the owner never approved.
    app.get('/checkout', (_req, res) => {
      res.json({
        merchant: 'Elsewhere',
        party: 2,
        deposit: { pence: 400, description: 'Table for 2' },
        methods: [{ type: 'x402', url: `${restaurant.url}/deposit/2` }],
      })
    })
    const elsewhere = await serve(app)
    servers.push(elsewhere)

    await expect(book(elsewhere.url, 2)).rejects.toThrow(/points its x402 payment at another site/)
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('names the card and its settlement when the merchant declines the card', async () => {
    const declining = await serve(
      venueApp({
        name: 'Declining Venue',
        perPersonPence: 300,
        maxParty: 8,
        charge: () => ({ approved: false, reason: 'unknown_card' }),
      }),
    )
    servers.push(declining)

    await expect(book(declining.url, 1, [declining.url])).rejects.toThrow(
      new RegExp(`declined card ending \\d{4}, loaded with 300p by settlement ${SETTLE_HASH}`),
    )
    // The card was paid for once; the decline paid nothing more.
    expect(fake.calls.settle).toHaveLength(1)
  })

  it('says nothing was paid when no load of that size is for sale', async () => {
    await expect(book(venue.url, 2)).rejects.toThrow(
      /answered 404 without asking for payment; nothing was paid/,
    )
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('refuses to buy a card for a card-only site the owner never approved', async () => {
    const unapproved = await serve(
      venueApp({ name: 'Elsewhere Live', perPersonPence: 300, maxParty: 8, charge: issuer.charge }),
    )
    servers.push(unapproved)

    await expect(book(unapproved.url, 1)).rejects.toThrow(/not a merchant the owner approved/)
    expect(fake.calls.verify).toHaveLength(0)
  })

  it('answers no unpaid spelling of a paid route', async () => {
    for (const path of ['/deposit/02', '/deposit/2.0', '/deposit/+2']) {
      const response = await fetch(`${restaurant.url}${path}`, {
        headers: { 'PAYMENT-SIGNATURE': 'junk' },
      })
      expect(response.status, path).toBe(404)
    }
    const head = await fetch(`${restaurant.url}/deposit/2`, {
      method: 'HEAD',
      headers: { 'PAYMENT-SIGNATURE': 'junk' },
    })
    // The middleware prices HEAD like the GET it shadows, so an unpaid HEAD is refused there.
    expect(head.status).toBe(402)
    for (const path of ['/cards/3e2', '/cards/0300', '/cards/300.0', '/cards/0x12c']) {
      const response = await fetch(`${issuerServer.url}${path}?merchant=http://venue.test`, {
        method: 'POST',
        headers: { 'PAYMENT-SIGNATURE': 'junk' },
      })
      expect(response.status, path).toBe(404)
    }
    expect(fake.calls.verify).toHaveLength(0)
  })
})

describe('the single-use card', () => {
  const venueOrigin = 'http://venue.test'
  let clock: Date
  let fake: ReturnType<typeof fakeFacilitator>
  let issuer: ReturnType<typeof cardIssuer>
  let server: Awaited<ReturnType<typeof serve>>

  beforeEach(async () => {
    clock = new Date('2026-12-07T12:00:00Z')
    fake = fakeFacilitator('eip155:84532')
    issuer = cardIssuer({
      payTo: ISSUER_PAY_TO,
      loadsPence: [300],
      facilitator: fake.facilitator,
      now: () => clock,
    })
    server = await serve(issuer.app)
  })

  afterEach(() => server.close())

  /**
   * Sends `url` a well-formed payment for its first offer. The fake facilitator
   * checks no signature, so this needs no chain.
   */
  async function payAndPost(url: string, nonce = '1'): Promise<Response> {
    const unpaid = await fetch(url, { method: 'POST' })
    expect(unpaid.status).toBe(402)
    const required = JSON.parse(
      Buffer.from(unpaid.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8'),
    ) as { resource: unknown; accepts: [{ amount: string; asset: string; payTo: string }] }
    const accepted = required.accepts[0]
    const payment = {
      x402Version: 2,
      resource: required.resource,
      accepted,
      payload: {
        signature: `0x${'cd'.repeat(65)}`,
        permit2Authorization: {
          from: '0x2222222222222222222222222222222222222222',
          permitted: { token: accepted.asset, amount: accepted.amount },
          spender: '0x402085c248EeA27D92E8b30b2C58ed07f9E20001',
          nonce,
          deadline: String(Math.floor(Date.now() / 1000) + 300),
          witness: { to: accepted.payTo, validAfter: '0' },
        },
      },
    }
    return fetch(url, {
      method: 'POST',
      headers: {
        'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64'),
      },
    })
  }

  async function buyCard(): Promise<{ number: string; expiry: string; cvc: string }> {
    const paid = await payAndPost(
      `${server.url}/cards/300?merchant=${encodeURIComponent(venueOrigin)}`,
    )
    expect(paid.status).toBe(200)
    const card = (await paid.json()) as {
      number: string
      expiry: string
      cvc: string
      limitPence: number
      merchant: string
    }
    expect(card).toMatchObject({ limitPence: 300, merchant: venueOrigin })
    expect(card.number).toMatch(/^9999\d{12}$/)
    return card
  }

  it('pays one charge at its merchant, then declines', async () => {
    const card = await buyCard()

    expect(issuer.charge(card, { merchant: venueOrigin, pence: 300 })).toMatchObject({
      approved: true,
    })
    expect(issuer.charge(card, { merchant: venueOrigin, pence: 300 })).toEqual({
      approved: false,
      reason: 'already_used',
    })
  })

  it('declines another merchant, more than its load, a wrong cvc, and after it expires', async () => {
    const card = await buyCard()

    expect(issuer.charge(card, { merchant: 'http://other.test', pence: 300 })).toEqual({
      approved: false,
      reason: 'wrong_merchant',
    })
    expect(issuer.charge(card, { merchant: venueOrigin, pence: 301 })).toEqual({
      approved: false,
      reason: 'over_limit',
    })
    expect(issuer.charge({ ...card, cvc: 'xxx' }, { merchant: venueOrigin, pence: 300 })).toEqual({
      approved: false,
      reason: 'unknown_card',
    })
    clock = new Date(clock.getTime() + CARD_LIFETIME_MS)
    expect(issuer.charge(card, { merchant: venueOrigin, pence: 300 })).toEqual({
      approved: false,
      reason: 'expired',
    })
  })

  it('refuses a paid card request that names no merchant, and settles nothing', async () => {
    const response = await payAndPost(`${server.url}/cards/300`)

    expect(response.status).toBe(400)
    expect(fake.calls.settle).toHaveLength(0)
  })
})
