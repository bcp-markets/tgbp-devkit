/**
 * The seller example over MPP, next to x402, against a fake facilitator. The
 * buyer signs real Permit2 and EIP-2612 payloads on a local anvil chain with
 * MockTgbp; the fake facilitator checks no signature.
 */
import { Challenge, Receipt } from 'mppx'
import { Mppx } from 'mppx/client'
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

import { retryPendingMpp, tgbpCharge, tgbpMppClientMethod } from '../examples/x402-seller/mpp.js'
import { sellerApp } from '../examples/x402-seller/seller.js'
import type { EvmTokenDeployment } from '../src/evm/index.js'
import { TGBP_BASE_SEPOLIA } from '../src/x402/server.js'
import { settleOnce } from '../src/x402/settlement.js'
import { startAnvil } from './anvil.js'
import { mockTgbpAbi, mockTgbpBytecode } from './fixtures/mock-tgbp.js'
import { fakeFacilitator, SETTLE_HASH, serve } from './x402-fakes.js'

const FIVE_PENCE = 5n * 10n ** 16n
const PAY_TO = '0x1111111111111111111111111111111111111111'

function decodeBase64Json(value: string | null): Record<string, unknown> {
  if (value === null) throw new Error('header missing')
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
}

describe('settleOnce', () => {
  it('returns a facilitator it already wraps unchanged, so protocols can share its records', () => {
    const once = settleOnce(fakeFacilitator('eip155:84532').facilitator)
    expect(settleOnce(once)).toBe(once)
  })
})

describe('the seller example over MPP and x402', () => {
  let anvil: Awaited<ReturnType<typeof startAnvil>>
  let publicClient: PublicClient
  let payerWallet: WalletClient
  let payer: Address
  let token: EvmTokenDeployment
  let fake: ReturnType<typeof fakeFacilitator>
  let seller: Awaited<ReturnType<typeof serve>>

  beforeAll(async () => {
    anvil = await startAnvil()
    const transport = http(anvil.url)
    publicClient = createPublicClient({ chain: foundry, transport, pollingInterval: 100 })
    // anvil's dev accounts are unlocked, so a JSON-RPC account needs no key in this repo.
    const [first] = await createWalletClient({ chain: foundry, transport }).getAddresses()
    if (!first) throw new Error('anvil returned no accounts')
    payer = first
    payerWallet = createWalletClient({ chain: foundry, transport, account: payer })
  })

  afterAll(() => anvil?.stop())

  beforeEach(async () => {
    const hash = await payerWallet.deployContract({
      abi: mockTgbpAbi,
      bytecode: mockTgbpBytecode,
      account: payer,
      chain: foundry,
    })
    const { contractAddress } = await publicClient.waitForTransactionReceipt({ hash })
    if (!contractAddress) throw new Error('MockTgbp did not deploy')
    token = {
      ...TGBP_BASE_SEPOLIA,
      chain: 'anvil',
      chainId: foundry.id,
      address: getAddress(contractAddress),
    }
    fake = fakeFacilitator(`eip155:${foundry.id}`)
    seller = await serve(sellerApp({ payTo: PAY_TO, token, facilitator: fake.facilitator }))
  })

  afterEach(() => seller.close())

  const clientMethod = (maxAmount = FIVE_PENCE) =>
    tgbpMppClientMethod({ publicClient, walletClient: payerWallet, token, maxAmount })

  /** An `Authorization: Payment` credential for the seller's current MPP challenge. */
  async function credential(): Promise<string> {
    const unpaid = await fetch(`${seller.url}/quote`)
    const challenge = Challenge.fromResponse(unpaid, { methods: [tgbpCharge] })
    return clientMethod().createCredential({ challenge, context: {} } as never)
  }

  const payWith = (authorization: string) =>
    fetch(`${seller.url}/quote`, { headers: { Authorization: authorization } })

  it('offers x402 terms and an MPP tgbp charge in one 402', async () => {
    const unpaid = await fetch(`${seller.url}/quote`)
    expect(unpaid.status).toBe(402)

    const x402 = decodeBase64Json(unpaid.headers.get('PAYMENT-REQUIRED')) as {
      accepts: [{ scheme: string; asset: string; amount: string; payTo: string }]
    }
    expect(x402.accepts[0]).toMatchObject({
      scheme: 'exact',
      asset: token.address,
      amount: FIVE_PENCE.toString(),
      payTo: PAY_TO,
    })

    const challenge = Challenge.fromResponse(unpaid, { methods: [tgbpCharge] })
    expect(challenge).toMatchObject({ method: 'tgbp', intent: 'charge' })
    expect(challenge.request).toMatchObject({
      amount: FIVE_PENCE.toString(),
      currency: token.address,
      recipient: PAY_TO,
      methodDetails: { chainId: foundry.id, name: 'tGBP', version: '1' },
    })
  })

  it('takes an MPP payment and answers 200 with a Payment-Receipt', async () => {
    const { fetch: mppFetch } = Mppx.create({ methods: [clientMethod()], polyfill: false })
    const response = await mppFetch(`${seller.url}/quote`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ paidWith: '5p of test tGBP' })
    expect(Receipt.fromResponse(response)).toMatchObject({
      method: 'tgbp',
      reference: SETTLE_HASH,
      status: 'success',
    })
    // The facilitator settled the seller's terms, signed as an exact-scheme Permit2 payment.
    expect(fake.calls.settle).toHaveLength(1)
    const settled = fake.calls.settle[0]
    expect(settled?.accepted).toMatchObject({
      amount: FIVE_PENCE.toString(),
      asset: token.address,
      payTo: PAY_TO,
    })
    expect(settled?.payload).toMatchObject({
      permit2Authorization: { from: payer, permitted: { amount: FIVE_PENCE.toString() } },
    })
    expect(settled?.extensions).toHaveProperty('eip2612GasSponsoring')
  })

  it('refuses a credential the facilitator rejects, and sends no quote', async () => {
    fake.refuseWith('invalid_exact_evm_payload_signature')
    const response = await payWith(await credential())
    expect(response.status).toBe(402)
    expect(response.headers.get('WWW-Authenticate')).toMatch(/^Payment /)
    expect(await response.text()).not.toContain('quote')
    expect(fake.calls.settle).toHaveLength(0)
  })

  it('refuses a credential when settlement fails', async () => {
    fake.failSettleWith('insufficient_funds')
    const response = await payWith(await credential())
    expect(response.status).toBe(402)
    expect(await response.text()).not.toContain('GBP is the currency')
  })

  it('refuses a replayed credential that already bought a quote, as final', async () => {
    const authorization = await credential()
    expect((await payWith(authorization)).status).toBe(200)

    const replay = await payWith(authorization)
    expect(replay.status).toBe(402)
    const body = await replay.text()
    expect(body).not.toContain('GBP is the currency')
    // invalid-challenge, not verification-failed: the mppx client does not pay again.
    expect(body).toContain('invalid-challenge')
    expect(fake.calls.settle).toHaveLength(1)
  })

  it('offers MPP on the paths Express matches to the route', async () => {
    for (const path of ['/quote/', '/Quote']) {
      const unpaid = await fetch(`${seller.url}${path}`)
      expect(unpaid.status).toBe(402)
      expect(unpaid.headers.get('WWW-Authenticate')).toMatch(/method="tgbp"/)
    }
  })

  it('keeps a challenge valid for the payment window plus the retry grace', async () => {
    const unpaid = await fetch(`${seller.url}/quote`)
    const challenge = Challenge.fromResponse(unpaid, { methods: [tgbpCharge] })
    const seconds = (Date.parse(challenge.expires ?? '') - Date.now()) / 1000
    expect(seconds).toBeGreaterThan(890)
    expect(seconds).toBeLessThanOrEqual(900)
  })

  it('resends the same credential while settlement is pending, and pays once', async () => {
    fake.pend()
    const { fetch: mppFetch } = Mppx.create({
      methods: [clientMethod()],
      fetch: retryPendingMpp(),
      polyfill: false,
    })
    setTimeout(() => fake.pend(false), 1_000)
    const response = await mppFetch(`${seller.url}/quote`)
    expect(response.status).toBe(200)
    expect(Receipt.fromResponse(response)).toMatchObject({ reference: SETTLE_HASH })
    const nonces = new Set(
      fake.calls.settle.map(
        (payment) =>
          (payment.payload as { permit2Authorization: { nonce: string } }).permit2Authorization
            .nonce,
      ),
    )
    expect(fake.calls.settle.length).toBeGreaterThan(1)
    expect(nonces.size).toBe(1)
  })

  it('refuses the same signed payment over x402 once it bought a quote over MPP', async () => {
    const authorization = await credential()
    expect((await payWith(authorization)).status).toBe(200)

    const unpaid = await fetch(`${seller.url}/quote`)
    const terms = decodeBase64Json(unpaid.headers.get('PAYMENT-REQUIRED')) as {
      resource: unknown
      accepts: [unknown]
    }
    const mpp = JSON.parse(
      Buffer.from(authorization.replace(/^Payment /, ''), 'base64url').toString('utf8'),
    ) as { payload: { payload: unknown; extensions?: unknown } }
    const x402 = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        resource: terms.resource,
        accepted: terms.accepts[0],
        payload: mpp.payload.payload,
        extensions: mpp.payload.extensions,
      }),
    ).toString('base64')
    const replay = await fetch(`${seller.url}/quote`, { headers: { 'PAYMENT-SIGNATURE': x402 } })
    expect(replay.status).toBe(402)
    expect(await replay.text()).not.toContain('GBP is the currency')
    expect(fake.calls.settle).toHaveLength(1)
  })

  it('answers 503 while settlement is pending, then the quote to a retry', async () => {
    fake.pend()
    const authorization = await credential()
    const pending = await payWith(authorization)
    expect(pending.status).toBe(503)
    expect(pending.headers.get('Retry-After')).toBe('2')

    fake.pend(false)
    const retry = await payWith(authorization)
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).not.toBeNull()
  })

  it('refuses to sign a challenge above its limit', async () => {
    const unpaid = await fetch(`${seller.url}/quote`)
    const challenge = Challenge.fromResponse(unpaid, { methods: [tgbpCharge] })
    await expect(
      clientMethod(FIVE_PENCE - 1n).createCredential({ challenge, context: {} } as never),
    ).rejects.toThrow(/above/)
  })
})
