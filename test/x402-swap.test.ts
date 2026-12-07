/**
 * Paying an x402 seller that prices in USDC on Base, by swapping tGBP to USDC
 * at payment time. USDC lives at a Base mainnet address, so the chain, the
 * seller and the swap API are all fakes here, and no anvil chain runs.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress, type PublicClient, type WalletClient } from 'viem'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createSpendGuard, type SpendGuard, type SpendPolicy } from '../src/agent/index.js'
import { formatAmount, parseAmount } from '../src/amount.js'
import { isTgbpKitError, TgbpKitError } from '../src/errors.js'
import { getEvmToken } from '../src/registry/index.js'
import {
  createTgbpPaymentFetch,
  TGBP_BASE_SEPOLIA,
  type TgbpUsdcSwapOptions,
  USDC_BASE,
} from '../src/x402/client.js'
import { SETTLE_HASH } from './x402-fakes.js'

const PAYER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const PAY_TO = '0x1111111111111111111111111111111111111111'
const DEPOSIT = '0x3333333333333333333333333333333333333333'
const DEPOSIT_HASH = `0x${'de'.repeat(32)}`
const TGBP = getEvmToken('base')
const PAID_URL = 'https://api.example.com/quote'
const REASON = { reason: 'a quote for the user' }
/** The seller's price: 0.05 USDC. */
const PRICE = 50_000n

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const decode = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'))

/** Base mainnet as the client sees it: tGBP and USDC balances, and the tGBP deposits sent. */
function fakeChain() {
  const state = { usdc: 0n, tgbpHeld: 10n ** 20n, deposits: [] as { to: string; amount: bigint }[] }
  const publicClient = {
    getChainId: async () => USDC_BASE.chainId,
    readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      if (getAddress(address) === USDC_BASE.address && functionName === 'balanceOf') {
        return state.usdc
      }
      if (getAddress(address) !== TGBP.address) throw new Error(`no contract at ${address}`)
      if (functionName === 'balanceOf') return state.tgbpHeld
      if (functionName === 'paused' || functionName === 'isBanned') return false
      throw new Error(`unexpected read of ${functionName}`)
    },
    simulateContract: async (request: unknown) => ({ request }),
    waitForTransactionReceipt: async ({ hash }: { hash: string }) => ({
      status: 'success',
      transactionHash: hash,
    }),
  } as unknown as PublicClient
  const walletClient = {
    account: { address: PAYER, type: 'json-rpc' },
    getChainId: async () => USDC_BASE.chainId,
    signTypedData: async () => `0x${'cd'.repeat(65)}`,
    writeContract: async ({ args }: { args: [string, bigint] }) => {
      const [to, amount] = args
      state.deposits.push({ to, amount })
      state.tgbpHeld -= amount
      return DEPOSIT_HASH
    },
  } as unknown as WalletClient
  return { state, publicClient, walletClient }
}

type Chain = ReturnType<typeof fakeChain>

/** A seller that prices in USDC on Base; it records each payment and takes the USDC. */
function fakeSeller(chain: Chain, offer: Record<string, unknown> = {}) {
  const paid: {
    accepted: { asset: string; amount: string }
    payload: { authorization: Record<string, string> }
  }[] = []
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    const signature = request.headers.get('PAYMENT-SIGNATURE')
    if (signature === null) {
      const terms = {
        x402Version: 2,
        resource: { url: PAID_URL },
        accepts: [
          {
            scheme: 'exact',
            network: `eip155:${USDC_BASE.chainId}`,
            asset: USDC_BASE.address,
            amount: PRICE.toString(),
            payTo: PAY_TO,
            maxTimeoutSeconds: 60,
            extra: { name: 'USD Coin', version: '2' },
            ...offer,
          },
        ],
      }
      return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encode(terms) } })
    }
    const payment = decode(signature)
    paid.push(payment)
    chain.state.usdc -= BigInt(payment.accepted.amount)
    const settlement = {
      success: true,
      transaction: SETTLE_HASH,
      network: `eip155:${USDC_BASE.chainId}`,
      payer: PAYER,
    }
    return Response.json({ quote: 'paid' }, { headers: { 'PAYMENT-RESPONSE': encode(settlement) } })
  }
  return { fetch: fetchFn as typeof fetch, paid }
}

interface SwapIntentFake {
  id: string
  chainId: string
  destinationChainId: string
  direction: string
  recipientAddress: string
  sourceRawAmount: string
  targetRawAmount: string
  status: string
}

/**
 * The swap API, buying USDC with tGBP at `gbpPerUsdc` (a fraction). An intent converts when it
 * is read while `converts` is on, and the USDC it buys lands in the payer's wallet.
 */
function fakeSwap(
  chain: Chain,
  options: { gbpPerUsdc?: [bigint, bigint]; bufferBps?: number; minimumUsd?: string } = {},
) {
  const [num, den] = options.gbpPerUsdc ?? [4n, 5n]
  const intents = new Map<string, SwapIntentFake>()
  const calls = {
    quotes: [] as string[],
    created: [] as Record<string, string>[],
    cancelled: [] as string[],
  }
  let converts = true
  const convert = (intent: SwapIntentFake | undefined) => {
    if (intent?.status !== 'active') return
    intent.status = 'converted'
    chain.state.usdc += BigInt(intent.targetRawAmount)
  }
  const swap = {
    getQuote: async ({ usdcAmount }: { usdcAmount: string }) => {
      calls.quotes.push(usdcAmount)
      const cost = (parseAmount(usdcAmount, 6) * 10n ** 12n * num) / den
      return {
        data: {
          direction: 'TGBP_TO_USDC',
          usdcAmount,
          gbpAmount: formatAmount(cost, 18),
          effectiveRate: formatAmount((10n ** 18n * num) / den, 18),
          firmQuoteBufferBps: options.bufferBps ?? 0,
        },
      }
    },
    getLimits: async () => ({ data: { minTransactionUsd: options.minimumUsd ?? '0' } }),
    getDepositSession: async () => ({ data: { depositAddress: DEPOSIT, chainId: 'base' } }),
    createSwapIntent: async (body: Record<string, string> & { id: string }) => {
      calls.created.push(body)
      const target = (BigInt(body.sourceRawAmount ?? '0') * den) / (num * 10n ** 12n)
      if (options.minimumUsd && target < parseAmount(options.minimumUsd, 6)) {
        throw new TgbpKitError('API_ERROR', 'POST /api/swap-intents failed with 400', {
          details: { status: 400, apiCode: 'amount_below_minimum' },
        })
      }
      const intent: SwapIntentFake = {
        id: body.id,
        chainId: body.chainId ?? '',
        destinationChainId: body.destinationChainId ?? '',
        direction: body.direction ?? '',
        recipientAddress: body.recipientAddress ?? '',
        sourceRawAmount: body.sourceRawAmount ?? '',
        targetRawAmount: target.toString(),
        status: 'active',
      }
      intents.set(body.id, intent)
      return { data: { ...intent }, idempotencyKey: body.id }
    },
    getSwapIntent: async (id: string) => {
      if (converts) convert(intents.get(id))
      const intent = intents.get(id)
      return { data: intent && { ...intent } }
    },
    cancelSwapIntent: async (id: string) => {
      calls.cancelled.push(id)
      const intent = intents.get(id)
      if (intent) intent.status = 'withdrawn'
      return { data: { ...intent, status: 'withdrawn' } }
    },
  } as unknown as TgbpUsdcSwapOptions['swap']
  return {
    swap,
    calls,
    intents,
    /** Whether a read converts an active intent. */
    converting: (on: boolean) => {
      converts = on
    },
  }
}

describe('paying a seller priced in USDC by swapping tGBP', () => {
  let dir: string
  let ledgerPath: string
  let chain: Chain
  let seller: ReturnType<typeof fakeSeller>
  let swapApi: ReturnType<typeof fakeSwap>

  /** Pays x402 to PAY_TO on Base, swapping to USDC, up to 10p a payment and a day. */
  const policy = (
    x402: Partial<NonNullable<SpendPolicy['x402']>> = { swapToUsdc: true },
    caps: Partial<SpendPolicy> = {},
  ): SpendPolicy => ({
    version: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    actions: ['swap', 'x402'],
    chains: ['base'],
    // The swap pays the USDC to the payer itself, so the payer is a destination too.
    destinations: [PAY_TO, PAYER],
    perTransferCap: '0.10',
    dailyCap: '0.10',
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: 'api.example.com', category: 'quotes' }],
      categoryBudgets: { quotes: '1' },
      paymentsPerMinute: 10,
      ...x402,
    },
    ...caps,
  })

  const guardFor = (spendPolicy = policy()) =>
    createSpendGuard({ policy: spendPolicy, ledgerPath, approver: async () => true })

  const payWith = (guard: SpendGuard, usdcSwap: TgbpUsdcSwapOptions | undefined = undefined) => {
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: chain.walletClient,
      maxPencePerRequest: 10,
      token: TGBP,
      guard,
      fetch: seller.fetch,
      usdcSwap: usdcSwap ?? { swap: swapApi.swap, pollIntervalMs: 20 },
    })
    return () => fetchPaid(PAID_URL, undefined, REASON)
  }

  const ledger = async (): Promise<Record<string, unknown>[]> =>
    (await readFile(ledgerPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => error,
    )

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tgbp-x402-swap-'))
    ledgerPath = join(dir, 'policy.ledger.jsonl')
    chain = fakeChain()
    seller = fakeSeller(chain)
    swapApi = fakeSwap(chain)
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('swaps tGBP for the USDC and pays the seller when the policy turns swapping on', async () => {
    const paid = await payWith(guardFor())()
    expect(paid.response.status).toBe(200)
    expect(await paid.response.json()).toEqual({ quote: 'paid' })
    expect(paid).toMatchObject({ asset: 'USDC', amount: PRICE, payTo: PAY_TO })
    expect(paid.settlement).toMatchObject({ success: true, transaction: SETTLE_HASH })

    // 0.05 USDC at 0.8 costs 0.04 tGBP, deposited to the swap's deposit address.
    expect(swapApi.calls.created).toMatchObject([
      {
        chainId: 'base',
        destinationChainId: 'base',
        direction: 'TGBP_TO_USDC',
        recipientAddress: PAYER,
        sourceRawAmount: (4n * 10n ** 16n).toString(),
      },
    ])
    expect(chain.state.deposits).toEqual([{ to: getAddress(DEPOSIT), amount: 4n * 10n ** 16n }])
    // The seller got an EIP-3009 authorization for its price in USDC.
    expect(seller.paid).toHaveLength(1)
    expect(seller.paid[0]?.accepted.asset).toBe(USDC_BASE.address)
    expect(seller.paid[0]?.payload.authorization).toMatchObject({
      from: PAYER,
      to: getAddress(PAY_TO),
      value: PRICE.toString(),
    })
  })

  it.each([
    ['the policy leaves swapping off', policy({}), true],
    ['no swap client is passed', policy(), false],
  ])('refuses a seller that takes only USDC when %s, as before', async (_, spendPolicy, swaps) => {
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: chain.walletClient,
      maxPencePerRequest: 10,
      token: TGBP,
      guard: guardFor(spendPolicy),
      fetch: seller.fetch,
      ...(swaps ? { usdcSwap: { swap: swapApi.swap } } : {}),
    })
    const error = await failure(fetchPaid(PAID_URL, undefined, REASON))
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED')).toBe(true)
    expect(swapApi.calls.quotes).toHaveLength(0)
    expect(seller.paid).toHaveLength(0)
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  it('refuses a USDC offer through Permit2, or off Base mainnet', async () => {
    seller = fakeSeller(chain, {
      extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' },
    })
    const error = await failure(payWith(guardFor())())
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED')).toBe(true)
    expect(() =>
      createTgbpPaymentFetch({
        publicClient: chain.publicClient,
        walletClient: chain.walletClient,
        maxPencePerRequest: 10,
        token: TGBP_BASE_SEPOLIA,
        guard: guardFor(),
        usdcSwap: { swap: swapApi.swap },
      }),
    ).toThrow('Base mainnet only')
  })

  it.each([
    ['perTransferCap', { perTransferCap: '0.06' }],
    ['dailyCap', { dailyCap: '0.06' }],
  ])(
    'refuses before any swap when the tGBP cost is over the %s, though the USDC price is under it',
    async (rule, caps) => {
      // 0.05 USDC at 1.5 costs 0.075 tGBP.
      swapApi = fakeSwap(chain, { gbpPerUsdc: [3n, 2n] })
      const error = await failure(payWith(guardFor(policy(undefined, caps)))())
      expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details.rule).toBe(rule)
      expect(swapApi.calls.quotes).toEqual(['0.05'])
      expect(swapApi.calls.created).toHaveLength(0)
      expect(chain.state.deposits).toHaveLength(0)
      expect(seller.paid).toHaveLength(0)
      await expect(readFile(ledgerPath)).rejects.toThrow()
    },
  )

  it("cancels the swap intent, and deposits nothing, when the intent's firm tGBP cost is over a cap", async () => {
    // The firm quote's 50% buffer takes the 0.04 price to a 0.06 deposit.
    swapApi = fakeSwap(chain, { bufferBps: 5_000 })
    const error = await failure(payWith(guardFor(policy(undefined, { perTransferCap: '0.05' })))())
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details).toMatchObject({
      action: 'swap',
      rule: 'perTransferCap',
      amount: '0.06',
      swapCancelled: true,
    })
    expect(swapApi.calls.cancelled).toEqual([swapApi.calls.created[0]?.id])
    expect(chain.state.deposits).toHaveLength(0)
    expect(seller.paid).toHaveLength(0)
  })

  it("throws SWAP_NOT_READY and pays nothing when the swap has not converted by the seller's deadline", async () => {
    swapApi.converting(false)
    seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
    const started = Date.now()
    const error = await failure(payWith(guardFor())())
    const id = swapApi.calls.created[0]?.id
    expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details).toEqual({
      swapIntentId: id,
      depositTransaction: DEPOSIT_HASH,
      status: 'active',
    })
    // It waited out the seller's window, counted from the 402, and no longer.
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(seller.paid).toHaveLength(0)
    expect((await ledger()).at(-1)).toMatchObject({
      record: 'swap-not-ready',
      action: 'swap',
      destination: PAYER,
      swapIntentId: id,
      transaction: DEPOSIT_HASH,
      status: 'active',
    })
  })

  it('pays the next USDC payment from what a late swap delivered, without a second swap', async () => {
    swapApi.converting(false)
    seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
    const pay = payWith(guardFor())
    expect(isTgbpKitError(await failure(pay()), 'SWAP_NOT_READY')).toBe(true)
    const id = swapApi.calls.created[0]?.id

    // While the earlier swap is still active, the next payment waits on it and starts no second.
    const again = await failure(pay())
    expect(isTgbpKitError(again, 'SWAP_NOT_READY') && again.details.swapIntentId).toBe(id)
    expect(swapApi.calls.created).toHaveLength(1)

    // Once it converts, the next payment spends its USDC.
    swapApi.converting(true)
    const paid = await pay()
    expect(paid.response.status).toBe(200)
    expect(swapApi.calls.created).toHaveLength(1)
    expect(chain.state.deposits).toHaveLength(1)
    expect(seller.paid).toHaveLength(1)
    const records = (await ledger()).filter((entry) => entry.record !== undefined)
    expect(records.map((entry) => entry.record)).toEqual([
      'swap-not-ready',
      'swap-converted',
      'settled',
    ])
    expect(records[2]).toMatchObject({ swapIntentId: id, transaction: SETTLE_HASH })
  })

  it('spends the USDC the payer holds first, and swaps only the shortfall', async () => {
    chain.state.usdc = PRICE
    const pay = payWith(guardFor())
    await pay()
    expect(swapApi.calls.created).toHaveLength(0)
    expect(chain.state.deposits).toHaveLength(0)

    // 0.02 USDC held, so 0.03 USDC is bought for 0.024 tGBP.
    chain.state.usdc = 20_000n
    await pay()
    expect(swapApi.calls.quotes).toEqual(['0.05', '0.05', '0.03'])
    expect(swapApi.calls.created).toMatchObject([
      { sourceRawAmount: (24n * 10n ** 15n).toString() },
    ])
    expect(seller.paid).toHaveLength(2)
  })

  it("swaps the swap service's minimum once, when the shortfall is below it", async () => {
    swapApi = fakeSwap(chain, { minimumUsd: '1' })
    const guard = guardFor(policy(undefined, { perTransferCap: '1', dailyCap: '1' }))
    await payWith(guard)()
    expect(swapApi.calls.created.map((body) => body.sourceRawAmount)).toEqual([
      (4n * 10n ** 16n).toString(),
      (8n * 10n ** 17n).toString(),
    ])
    expect(chain.state.deposits).toEqual([{ to: getAddress(DEPOSIT), amount: 8n * 10n ** 17n }])
    // What the seller did not take stays in the wallet for the next payment.
    expect(chain.state.usdc).toBe(10n ** 6n - PRICE)
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.8' })
  })

  it("records both legs: the tGBP spent, the USDC paid, the rate, the swap intent and the seller's settlement", async () => {
    const guard = guardFor()
    await payWith(guard)()
    const id = swapApi.calls.created[0]?.id
    const swapLeg = {
      swapIntentId: id,
      usdc: '0.05',
      rate: '0.8',
    }
    expect(await ledger()).toMatchObject([
      {
        action: 'x402',
        destination: PAY_TO,
        url: PAID_URL,
        amount: '0.04',
        asset: 'USDC',
        usdc: '0.05',
        rate: '0.8',
        firstPayment: true,
      },
      { action: 'swap', chain: 'base', destination: PAYER, amount: '0.04', ...swapLeg },
      {
        record: 'swap-converted',
        action: 'swap',
        amount: '0.04',
        ...swapLeg,
        transaction: DEPOSIT_HASH,
        status: 'converted',
      },
      {
        record: 'settled',
        action: 'x402',
        destination: PAY_TO,
        url: PAID_URL,
        amount: '0.04',
        asset: 'USDC',
        ...swapLeg,
        transaction: SETTLE_HASH,
      },
    ])
    // The pounds count once, at the swap.
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.04' })
  })
})
