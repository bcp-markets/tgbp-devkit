/**
 * Paying an x402 seller that prices in USDC on Base, by swapping tGBP to USDC
 * at payment time. USDC lives at a Base mainnet address, so the chain, the
 * seller and the swap API are all fakes here, and no anvil chain runs.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress, type PublicClient, type WalletClient } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSpendGuard,
  ReceiptLedger,
  type SpendGuard,
  type SpendPolicy,
} from '../src/agent/index.js'
import { formatAmount, parseAmount } from '../src/amount.js'
import { isTgbpKitError, TgbpKitError } from '../src/errors.js'
import { getEvmToken } from '../src/registry/index.js'
import {
  closeSwap,
  createTgbpPaymentFetch,
  TGBP_BASE_SEPOLIA,
  type TgbpUsdcSwapOptions,
  USDC_BASE,
} from '../src/x402/client.js'
import { TGBP_EIP712_DOMAIN } from '../src/x402/token.js'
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

/** The tGBP API's screen of PAY_TO on Base, with the verdict given. */
const screen = (verdict: string) => ({
  chain: 'base',
  address: PAY_TO,
  verdict,
  riskScore: 4.5,
  directHit: verdict === 'ofac',
  sanctionsDesignations: verdict === 'ofac' ? ['SDN'] : [],
  screenedAt: '2026-12-07T12:00:00.000Z',
  fromCache: false,
})

/** An API client whose payee screen answers with `verdict`. */
const screener = (verdict = 'low') => ({
  screenAddress: vi.fn(async () => ({ success: true as const, data: screen(verdict) as never })),
})

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const decode = (value: string) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'))

/** Base mainnet as the client sees it: tGBP and USDC balances, and the tGBP deposits sent. */
function fakeChain() {
  const state = {
    usdc: 0n,
    tgbpHeld: 10n ** 20n,
    deposits: [] as { to: string; amount: bigint }[],
    paused: false,
    /** Thrown by the deposit's broadcast, when set. */
    writeError: undefined as unknown,
    /** USDC on its way to the payer: each lands once its balance has been read `reads` times. */
    arrivals: [] as { amount: bigint; reads: number }[],
  }
  const publicClient = {
    getChainId: async () => USDC_BASE.chainId,
    readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      if (getAddress(address) === USDC_BASE.address && functionName === 'balanceOf') {
        for (const arrival of state.arrivals) {
          arrival.reads -= 1
          if (arrival.reads === 0) state.usdc += arrival.amount
        }
        state.arrivals = state.arrivals.filter((arrival) => arrival.reads > 0)
        return state.usdc
      }
      if (getAddress(address) !== TGBP.address) throw new Error(`no contract at ${address}`)
      if (functionName === 'balanceOf') return state.tgbpHeld
      if (functionName === 'paused') return state.paused
      if (functionName === 'isBanned') return false
      if (functionName === 'allowance') return 10n ** 30n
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
      if (state.writeError !== undefined) throw state.writeError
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
function fakeSeller(
  chain: Chain,
  offer: Record<string, unknown> = {},
  otherOffers: Record<string, unknown>[] = [],
) {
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
          ...otherOffers,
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
  options: {
    gbpPerUsdc?: [bigint, bigint]
    bufferBps?: unknown
    minimumUsd?: string
    /** Whether the refusal of a swap under the minimum names the minimum. Default true. */
    minimumInRefusal?: boolean
  } = {},
) {
  const [num, den] = options.gbpPerUsdc ?? [4n, 5n]
  const intents = new Map<string, SwapIntentFake>()
  const calls = {
    quotes: [] as string[],
    created: [] as Record<string, string>[],
    cancelled: [] as string[],
  }
  let converts = true
  /** Overrides, for one test: each replaces the fake's own answer. */
  const fail: {
    read?: (id: string) => unknown
    limits?: () => unknown
    session?: Record<string, unknown>
    /** Changes the intent the API answers a create with. */
    tamper?: (intent: SwapIntentFake) => void
    /** The USDC a converting intent delivers, from the USDC it targets. */
    delivers?: (target: bigint) => bigint
    /**
     * The payer's USDC balance reads after an intent converts before its USDC lands; infinite
     * for never. Unset, it lands as the intent converts.
     */
    lateBy?: number
    /** Answers a cancel in place of the fake. */
    cancel?: (id: string) => unknown
  } = {}
  const convert = (intent: SwapIntentFake | undefined) => {
    if (intent?.status !== 'active') return
    intent.status = 'converted'
    const target = BigInt(intent.targetRawAmount)
    const amount = fail.delivers ? fail.delivers(target) : target
    if (fail.lateBy === undefined) chain.state.usdc += amount
    else chain.state.arrivals.push({ amount, reads: fail.lateBy })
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
          ...('bufferBps' in options ? { firmQuoteBufferBps: options.bufferBps } : {}),
        },
      }
    },
    getLimits: async () =>
      fail.limits ? fail.limits() : { data: { minTransactionUsd: options.minimumUsd ?? '0' } },
    getDepositSession: async () => ({
      data: fail.session ?? {
        depositAddress: DEPOSIT,
        chainId: 'base',
        status: 'active',
        tokenAddress: TGBP.address,
      },
    }),
    createSwapIntent: async (body: Record<string, string> & { id: string }) => {
      calls.created.push(body)
      const target = (BigInt(body.sourceRawAmount ?? '0') * den) / (num * 10n ** 12n)
      if (options.minimumUsd && target < parseAmount(options.minimumUsd, 6)) {
        const details =
          options.minimumInRefusal === false ? {} : { details: { minimumUsd: options.minimumUsd } }
        throw new TgbpKitError('API_ERROR', 'POST /api/swap-intents failed with 409', {
          details: {
            status: 409,
            apiCode: 'transaction_minimum_not_met',
            body: { error: { code: 'transaction_minimum_not_met', ...details } },
          },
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
      const answer = { ...intent }
      fail.tamper?.(answer)
      return { data: answer, idempotencyKey: body.id }
    },
    getSwapIntent: async (id: string) => {
      if (fail.read) return fail.read(id)
      if (converts) convert(intents.get(id))
      const intent = intents.get(id)
      return { data: intent && { ...intent } }
    },
    cancelSwapIntent: async (id: string) => {
      calls.cancelled.push(id)
      if (fail.cancel) return fail.cancel(id)
      const intent = intents.get(id)
      if (intent) intent.status = 'withdrawn'
      return { data: { ...intent, status: 'withdrawn' } }
    },
  } as unknown as TgbpUsdcSwapOptions['swap']
  return {
    swap,
    calls,
    intents,
    fail,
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
  /** The tGBP API's payee screen: low risk unless a test swaps it. */
  let api: ReturnType<typeof screener>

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

  const payWith = (guard: SpendGuard, maxPencePerRequest = 10) => {
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: chain.walletClient,
      maxPencePerRequest,
      token: TGBP,
      guard,
      fetch: seller.fetch,
      usdcSwap: { swap: swapApi.swap, pollIntervalMs: 20 },
      api,
    })
    return (init?: RequestInit) => fetchPaid(PAID_URL, init, REASON)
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
    api = screener()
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
    [
      'the policy leaves swapping off',
      policy({}),
      true,
      'the spend policy does not set x402.swapToUsdc',
    ],
    [
      'no swap client is passed',
      policy(),
      false,
      'no usdcSwap was passed to createTgbpPaymentFetch',
    ],
  ])(
    'refuses a seller that takes only USDC when %s, as before, and says why',
    async (_, spendPolicy, swaps, why) => {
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
      expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED') && error.details.usdcRefusedBecause).toBe(
        why,
      )
      expect(swapApi.calls.quotes).toHaveLength(0)
      expect(seller.paid).toHaveLength(0)
      await expect(readFile(ledgerPath)).rejects.toThrow()
    },
  )

  it('refuses a USDC offer through Permit2, or off Base mainnet', async () => {
    seller = fakeSeller(chain, {
      extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' },
    })
    const error = await failure(payWith(guardFor())())
    expect(
      isTgbpKitError(error, 'PAYMENT_NOT_OFFERED') && error.details.usdcRefusedBecause,
    ).toMatch(/EIP-3009/)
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

  it('refuses a USDC price under an AP2 mandate before any quote, swap or ledger entry', async () => {
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: chain.walletClient,
      maxPencePerRequest: 10,
      token: TGBP,
      guard: guardFor(),
      fetch: seller.fetch,
      usdcSwap: { swap: swapApi.swap, pollIntervalMs: 20 },
    })
    // Refused before the guard reads it, so any mandate text will do.
    const error = await failure(fetchPaid(PAID_URL, undefined, { ...REASON, mandate: 'a.b.c' }))
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED') && error.details.usdcRefusedBecause).toBe(
      'AP2 mandates are denominated in GBP, and the kit does not pay a USDC price under one',
    )
    expect(swapApi.calls.quotes).toHaveLength(0)
    expect(swapApi.calls.created).toHaveLength(0)
    expect(chain.state.deposits).toHaveLength(0)
    expect(seller.paid).toHaveLength(0)
    await expect(readFile(ledgerPath)).rejects.toThrow()
  })

  describe('screening the payee', () => {
    /** Pays with a receipt ledger, screening through `screenApi`, or through no API when undefined. */
    const payScreened = async (screenApi: typeof api | undefined) => {
      const receipts = new ReceiptLedger({
        path: join(dir, 'receipts.jsonl'),
        keyPath: join(dir, 'receipt-key.pem'),
      })
      const signs = vi.spyOn(chain.walletClient, 'signTypedData')
      const fetchPaid = createTgbpPaymentFetch({
        publicClient: chain.publicClient,
        walletClient: chain.walletClient,
        maxPencePerRequest: 10,
        token: TGBP,
        guard: guardFor(),
        fetch: seller.fetch,
        receipts,
        usdcSwap: { swap: swapApi.swap, pollIntervalMs: 20 },
        ...(screenApi ? { api: screenApi } : {}),
      })
      const outcome = await failure(fetchPaid(PAID_URL, undefined, REASON))
      return { receipts, signs, outcome }
    }

    it('screens the USDC seller on Base and pays a low-risk one, recording the screen', async () => {
      const { receipts, outcome } = await payScreened(api)
      expect(api.screenAddress).toHaveBeenCalledWith(
        { chain: 'base', address: PAY_TO },
        { retry: false },
      )
      expect(outcome).toBeUndefined()
      expect(seller.paid).toHaveLength(1)
      expect(chain.state.deposits).toHaveLength(1)
      const [receipt] = await receipts.receipts()
      expect(receipt).toMatchObject({
        outcome: 'settled',
        asset: USDC_BASE.address,
        screening: { verdict: 'low', chain: 'base' },
      })
      expect(
        (await ledger()).find((entry) => entry.action === 'x402' && !entry.record),
      ).toMatchObject({ asset: 'USDC', screening: { verdict: 'low' } })
    })

    it.each([
      ['a high-risk', 'PAYEE_HIGH_RISK', 'payeeRiskThreshold', () => screener('high')],
      ['an unscreened mainnet', 'PAYEE_UNSCREENED', 'allowUnscreenedPayee', () => undefined],
    ])(
      'refuses %s USDC seller before any swap, deposit, reserve or signature',
      async (_, code, rule, makeApi) => {
        const { receipts, signs, outcome } = await payScreened(makeApi())
        expect(outcome).toMatchObject({ code, details: { rule, payTo: PAY_TO } })
        // The quote is only read: no intent is registered and nothing moves.
        expect(swapApi.calls.created).toHaveLength(0)
        expect(chain.state.deposits).toHaveLength(0)
        expect(signs).not.toHaveBeenCalled()
        expect(seller.paid).toHaveLength(0)
        await expect(readFile(ledgerPath)).rejects.toThrow()
        const [receipt, ...rest] = await receipts.receipts()
        expect(rest).toEqual([])
        expect(receipt).toMatchObject({
          outcome: 'refused',
          asset: USDC_BASE.address,
          authority: { rule },
          screening: (outcome as { details: { screening: unknown } }).details.screening,
        })
        expect(outcome).toMatchObject({ details: { receipt: { id: receipt?.id } } })
      },
    )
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
    // The firm quote's 5% buffer takes the 0.04 price to a 0.042 deposit.
    swapApi = fakeSwap(chain, { bufferBps: 500 })
    const error = await failure(payWith(guardFor(policy(undefined, { perTransferCap: '0.041' })))())
    expect(isTgbpKitError(error, 'SPEND_POLICY_DENIED') && error.details).toMatchObject({
      action: 'swap',
      rule: 'perTransferCap',
      amount: '0.042',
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
    // A payment that throws SWAP_NOT_READY stays counted, so three need room under the daily cap.
    const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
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
      'swap-deposited',
      'swap-not-ready',
      'swap-converted',
      'settled',
    ])
    expect(records[3]).toMatchObject({ swapIntentId: id, transaction: SETTLE_HASH })
  })

  it('spends the USDC the payer holds first, and swaps only the shortfall', async () => {
    chain.state.usdc = PRICE
    // The swap is checked against the daily cap on top of the payment it funds, so leave room.
    const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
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
    await payWith(guard, 100)()
    expect(swapApi.calls.created.map((body) => body.sourceRawAmount)).toEqual([
      (4n * 10n ** 16n).toString(),
      (8n * 10n ** 17n).toString(),
    ])
    expect(chain.state.deposits).toEqual([{ to: getAddress(DEPOSIT), amount: 8n * 10n ** 17n }])
    // What the seller did not take stays in the wallet for the next payment.
    expect(chain.state.usdc).toBe(10n ** 6n - PRICE)
    // The swap is checked against the caps at 0.8, but only the payment's 0.04 counts.
    expect((await ledger())[1]).toMatchObject({ action: 'swap', amount: '0.8', usdc: '1' })
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.04' })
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
        record: 'swap-deposited',
        action: 'swap',
        destination: getAddress(DEPOSIT),
        amount: '0.04',
        ...swapLeg,
        transaction: DEPOSIT_HASH,
      },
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
    // The pounds count once, at the payment.
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.04' })
  })

  describe('a swap still open from an earlier payment', () => {
    /** A first payment whose swap does not convert in time, leaving it open in the ledger. */
    const leaveOpen = async () => {
      swapApi.converting(false)
      seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
      const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
      expect(isTgbpKitError(await failure(pay()), 'SWAP_NOT_READY')).toBe(true)
      return { pay, id: swapApi.calls.created[0]?.id as string }
    }

    it('is found by its swap leg, even when no swap-not-ready record was written', async () => {
      const { pay, id } = await leaveOpen()
      // As if the process had stopped after the deposit, before it recorded the swap not ready.
      const kept = (await ledger()).filter((entry) => entry.record !== 'swap-not-ready')
      await writeFile(ledgerPath, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
      const again = await failure(pay())
      expect(isTgbpKitError(again, 'SWAP_NOT_READY') && again.details).toMatchObject({
        swapIntentId: id,
        depositTransaction: DEPOSIT_HASH,
        status: 'active',
      })
      expect(swapApi.calls.created).toHaveLength(1)
    })

    it('stops the payment, and starts no second swap, when its status cannot be read', async () => {
      const { pay, id } = await leaveOpen()
      swapApi.fail.read = () => {
        throw new TgbpKitError('API_UNREACHABLE', 'GET /api/swap-intents failed')
      }
      const again = await failure(pay())
      expect(isTgbpKitError(again, 'SWAP_NOT_READY') && again.details).toMatchObject({
        swapIntentId: id,
        statusError: 'GET /api/swap-intents failed',
      })
      expect(swapApi.calls.created).toHaveLength(1)
      expect(chain.state.deposits).toHaveLength(1)

      // An answer for another intent is no read of this one.
      swapApi.fail.read = () => ({ data: { id: 'other', status: 'converted' } })
      const other = await failure(pay())
      expect(isTgbpKitError(other, 'SWAP_NOT_READY') && other.details.statusError).toMatch(
        /intent other/,
      )
      expect((other as Error).message).toMatch(/closeSwap/)
      expect(swapApi.calls.created).toHaveLength(1)

      // An operator who has checked the swap closes it, and the next payment swaps afresh.
      await closeSwap({ guard: guardFor(), swapIntentId: id, reason: 'read fails for good' })
      swapApi.fail.read = undefined
      swapApi.converting(true)
      await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
      expect(swapApi.calls.created).toHaveLength(2)
    })

    it('stays open when it ended unconverted after its deposit, until an operator closes it', async () => {
      const { pay, id } = await leaveOpen()
      const intent = swapApi.intents.get(id)
      if (intent) intent.status = 'expired'
      const ended = await failure(pay())
      expect(isTgbpKitError(ended, 'SWAP_FAILED') && ended.details).toEqual({
        swapIntentId: id,
        depositTransaction: DEPOSIT_HASH,
        status: 'expired',
      })
      expect((ended as Error).message).toMatch(/may already have arrived/)
      expect((ended as Error).message).toMatch(/closeSwap/)
      expect((await ledger()).at(-1)).toMatchObject({
        record: 'swap-ended',
        swapIntentId: id,
        status: 'expired',
      })

      // The swap-ended record does not close it: the next payment neither reads nor swaps.
      swapApi.converting(true)
      seller = fakeSeller(chain)
      const pay2 = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
      const still = await failure(pay2())
      expect(isTgbpKitError(still, 'SWAP_FAILED') && still.details.swapIntentId).toBe(id)
      expect(swapApi.calls.created).toHaveLength(1)
      expect(chain.state.deposits).toHaveLength(1)

      await expect(
        closeSwap({ guard: guardFor(), swapIntentId: id, reason: 'refund checked' }),
      ).resolves.toMatchObject({
        record: 'swap-closed',
        action: 'swap',
        swapIntentId: id,
        transaction: DEPOSIT_HASH,
        reason: 'refund checked',
      })
      const paid = await pay2()
      expect(paid.response.status).toBe(200)
      expect(swapApi.calls.created).toHaveLength(2)
    })

    it('is closed when it ended unconverted with no deposit sent, and the payment after swaps afresh', async () => {
      // The deposit is refused before it is sent, and the cancel fails, so the leg stays open.
      chain.state.paused = true
      swapApi.fail.cancel = () => {
        throw new Error('cancel down')
      }
      const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
      const refused = await failure(pay())
      const id = swapApi.calls.created[0]?.id as string
      expect(isTgbpKitError(refused, 'TOKEN_PAUSED') && refused.details).toMatchObject({
        swapIntentId: id,
        swapCancelled: false,
      })
      chain.state.paused = false
      swapApi.fail.cancel = undefined
      const intent = swapApi.intents.get(id)
      if (intent) intent.status = 'expired'

      const ended = await failure(pay())
      expect(isTgbpKitError(ended, 'SWAP_NOT_READY') && ended.details).toEqual({
        swapIntentId: id,
        status: 'expired',
      })
      expect((await ledger()).at(-1)).toMatchObject({ record: 'swap-ended', swapIntentId: id })
      await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
      expect(swapApi.calls.created).toHaveLength(2)
    })

    it("waits for a converted swap's USDC before it closes it, and starts no second swap", async () => {
      const { pay, id } = await leaveOpen()
      swapApi.fail.lateBy = 3
      swapApi.converting(true)
      const paid = await pay()
      expect(paid.response.status).toBe(200)
      expect(swapApi.calls.created).toHaveLength(1)
      expect(chain.state.deposits).toHaveLength(1)
      expect((await ledger()).filter((entry) => entry.record === 'swap-converted')).toMatchObject([
        { swapIntentId: id },
      ])
    })

    it('keeps a converted swap open while its USDC has not arrived, and starts no second swap', async () => {
      const { pay, id } = await leaveOpen()
      swapApi.fail.lateBy = Number.POSITIVE_INFINITY
      swapApi.converting(true)
      const error = await failure(pay())
      expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details).toMatchObject({
        swapIntentId: id,
        depositTransaction: DEPOSIT_HASH,
        status: 'converted',
      })
      expect((await ledger()).at(-1)).toMatchObject({
        record: 'swap-not-ready',
        swapIntentId: id,
        status: 'converted',
      })
      expect(swapApi.calls.created).toHaveLength(1)
      expect(chain.state.deposits).toHaveLength(1)
      expect(seller.paid).toHaveLength(0)
    })
  })

  it('records the deposit before it waits, to the deposit address', async () => {
    swapApi.converting(false)
    let atWait: Record<string, unknown>[] = []
    swapApi.fail.read = (id) => {
      atWait = []
      return readFile(ledgerPath, 'utf8').then((text) => {
        atWait = text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        return { data: { ...swapApi.intents.get(id) } }
      })
    }
    seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
    await failure(payWith(guardFor())())
    expect(atWait.at(-1)).toMatchObject({
      record: 'swap-deposited',
      destination: getAddress(DEPOSIT),
      transaction: DEPOSIT_HASH,
      swapIntentId: swapApi.calls.created[0]?.id,
    })
  })

  it('cancels the intent and closes the swap when the deposit fails before it is sent', async () => {
    chain.state.paused = true
    const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
    const error = await failure(pay())
    const id = swapApi.calls.created[0]?.id
    expect(isTgbpKitError(error, 'TOKEN_PAUSED') && error.details).toMatchObject({
      swapIntentId: id,
      swapCancelled: true,
    })
    expect(swapApi.calls.cancelled).toEqual([id])
    expect((await ledger()).at(-1)).toMatchObject({
      record: 'swap-ended',
      swapIntentId: id,
      status: 'withdrawn',
    })
    // The closed swap does not hold up the next payment.
    chain.state.paused = false
    await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
    expect(swapApi.calls.created).toHaveLength(2)
  })

  it('keeps the intent, and records it not ready, when the deposit may have been sent', async () => {
    chain.state.writeError = new Error('connection reset')
    const error = await failure(payWith(guardFor())())
    const id = swapApi.calls.created[0]?.id
    // Not a kit error, so the swap intent rides on the error itself.
    expect(error).toMatchObject({ message: 'connection reset', swapIntentId: id })
    expect(swapApi.calls.cancelled).toHaveLength(0)
    const last = (await ledger()).at(-1)
    expect(last).toMatchObject({ record: 'swap-not-ready', swapIntentId: id })
    expect(last?.transaction).toBeUndefined()
  })

  it.each([
    ['an error', new Error('no'), { message: 'no' }],
    ['a thrown string', 'no', { message: 'no', cause: 'no' }],
  ])('notes the cancel on %s that is not a kit error', async (_, thrown, shape) => {
    const guard = guardFor()
    const failing: SpendGuard = {
      ...guard,
      authorize: (request, signal) =>
        request.action === 'swap' ? Promise.reject(thrown) : guard.authorize(request, signal),
    }
    const error = await failure(payWith(failing)())
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      ...shape,
      swapIntentId: swapApi.calls.created[0]?.id,
      swapCancelled: true,
    })
  })

  it('throws SWAP_NOT_READY with the cancel as its cause when the caller cancels the wait', async () => {
    swapApi.converting(false)
    const caller = new AbortController()
    const reason = new Error('gave up')
    setTimeout(() => caller.abort(reason), 100)
    const started = Date.now()
    const error = await failure(payWith(guardFor())({ signal: caller.signal }))
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details).toMatchObject({
      swapIntentId: swapApi.calls.created[0]?.id,
      depositTransaction: DEPOSIT_HASH,
      cancelled: true,
    })
    expect((error as Error).cause).toBe(reason)
    expect((await ledger()).at(-1)).toMatchObject({ record: 'swap-not-ready' })
  })

  it('stops waiting at once when the swap API refuses the read for good', async () => {
    swapApi.fail.read = () => {
      throw new TgbpKitError('API_ERROR', 'GET /api/swap-intents/x failed with 404', {
        details: { status: 404 },
      })
    }
    const started = Date.now()
    const error = await failure(payWith(guardFor())())
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details.statusError).toMatch(/404/)
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a poll interval of %s at construction',
    (pollIntervalMs) => {
      expect(() =>
        createTgbpPaymentFetch({
          publicClient: chain.publicClient,
          walletClient: chain.walletClient,
          maxPencePerRequest: 10,
          token: TGBP,
          guard: guardFor(),
          usdcSwap: { swap: swapApi.swap, pollIntervalMs },
        }),
      ).toThrow('pollIntervalMs')
    },
  )

  it('pays, and reports it, when the swap-converted record cannot be written', async () => {
    const guard = guardFor()
    const failing: SpendGuard = {
      ...guard,
      record: (fields) =>
        fields.record === 'swap-converted'
          ? Promise.reject(new Error('disk full'))
          : (guard.record?.(fields) as ReturnType<NonNullable<SpendGuard['record']>>),
    }
    const paid = await payWith(failing)()
    expect(paid).toMatchObject({ asset: 'USDC', recordError: 'disk full' })
    expect(seller.paid).toHaveLength(1)
  })

  it('pays nothing, and keeps the swap open, when a converted swap delivered less than it bought', async () => {
    swapApi.fail.delivers = (target) => target - 1n
    seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
    const pay = payWith(guardFor(policy(undefined, { dailyCap: '1' })))
    const error = await failure(pay())
    expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details).toMatchObject({
      status: 'converted',
      balance: PRICE - 1n,
    })
    expect(seller.paid).toHaveLength(0)
    expect(isTgbpKitError(await failure(pay()), 'SWAP_NOT_READY')).toBe(true)
    expect(swapApi.calls.created).toHaveLength(1)
  })

  it("waits for a converted swap's USDC to reach the payer before it pays", async () => {
    swapApi.fail.lateBy = 3
    const paid = await payWith(guardFor())()
    expect(paid).toMatchObject({ asset: 'USDC' })
    expect(swapApi.calls.created).toHaveLength(1)
    expect(chain.state.deposits).toHaveLength(1)
    const records = (await ledger()).filter((entry) => entry.record !== undefined)
    expect(records.map((entry) => entry.record)).toEqual([
      'swap-deposited',
      'swap-converted',
      'settled',
    ])
    // The balance before the deposit, from which the USDC is seen to arrive.
    expect(records[0]).toMatchObject({ usdcBefore: '0' })
  })

  it('keeps a converted swap open, and starts no second, while its USDC has not arrived', async () => {
    swapApi.fail.lateBy = Number.POSITIVE_INFINITY
    seller = fakeSeller(chain, { maxTimeoutSeconds: 1 })
    const guard = guardFor(policy(undefined, { dailyCap: '1' }))
    const pay = payWith(guard)
    const error = await failure(pay())
    const id = swapApi.calls.created[0]?.id
    expect(isTgbpKitError(error, 'SWAP_NOT_READY') && error.details).toMatchObject({
      swapIntentId: id,
      depositTransaction: DEPOSIT_HASH,
      status: 'converted',
      balance: 0n,
    })
    const written = await ledger()
    expect(written.at(-1)).toMatchObject({
      record: 'swap-not-ready',
      swapIntentId: id,
      status: 'converted',
    })
    expect(written.some((entry) => entry.record === 'swap-converted')).toBe(false)
    // The open swap counts against the day, with the payment.
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.08' })

    const again = await failure(pay())
    expect(isTgbpKitError(again, 'SWAP_NOT_READY') && again.details).toMatchObject({
      swapIntentId: id,
      status: 'converted',
    })
    expect((again as Error).message).toMatch(/closeSwap/)
    expect(swapApi.calls.created).toHaveLength(1)
    expect(chain.state.deposits).toHaveLength(1)
    expect(seller.paid).toHaveLength(0)

    // Once it lands, the next payment spends it from the wallet, still with no second swap.
    chain.state.arrivals = []
    chain.state.usdc += PRICE
    swapApi.fail.lateBy = undefined
    await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
    expect(swapApi.calls.created).toHaveLength(1)
    // The payment after counts that settled payment towards the swap's USDC, so it closes the
    // swap as arrived, then swaps afresh.
    await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
    expect(swapApi.calls.created).toHaveLength(2)
    expect(
      (await ledger())
        .filter((entry) => entry.record === 'swap-converted')
        .map((entry) => entry.swapIntentId),
    ).toEqual([id, swapApi.calls.created[1]?.id])
    // Neither converted swap counts: four payments of 0.04.
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.16' })
  })

  it('keeps a swap that ended after its deposit open, and counted, until an operator closes it', async () => {
    swapApi.fail.read = (id) => ({ data: { ...swapApi.intents.get(id), status: 'expired' } })
    const guard = guardFor(policy(undefined, { dailyCap: '1' }))
    const pay = payWith(guard)
    const error = await failure(pay())
    const id = swapApi.calls.created[0]?.id as string
    expect(isTgbpKitError(error, 'SWAP_FAILED') && error.details).toEqual({
      swapIntentId: id,
      depositTransaction: DEPOSIT_HASH,
      status: 'expired',
    })
    expect((error as Error).message).toMatch(/Send nothing more for this swap/)

    swapApi.fail.read = undefined
    const blocked = await failure(pay())
    expect(isTgbpKitError(blocked, 'SWAP_FAILED') && blocked.details.swapIntentId).toBe(id)
    expect(swapApi.calls.created).toHaveLength(1)
    expect(chain.state.deposits).toHaveLength(1)

    await closeSwap({ guard, swapIntentId: id, reason: 'refund arrived' })
    await expect(pay()).resolves.toMatchObject({ asset: 'USDC' })
    expect(swapApi.calls.created).toHaveLength(2)
    // Three payments of 0.04, and the closed swap's 0.04: only the converted swap is left out.
    await expect(guard.budget()).resolves.toMatchObject({ spent: '0.16' })
  })

  it('closes a swap only with a reason, only when the ledger holds it, and only once', async () => {
    swapApi.fail.read = (id) => ({ data: { ...swapApi.intents.get(id), status: 'failed' } })
    const guard = guardFor()
    await failure(payWith(guard)())
    const id = swapApi.calls.created[0]?.id as string
    await expect(closeSwap({ guard, swapIntentId: id, reason: ' ' })).rejects.toThrow('reason')
    await expect(
      closeSwap({ guard, swapIntentId: 'not-in-the-ledger', reason: 'checked' }),
    ).rejects.toThrow('holds no swap')
    await closeSwap({ guard, swapIntentId: id, reason: 'checked' })
    await expect(closeSwap({ guard, swapIntentId: id, reason: 'checked' })).rejects.toThrow(
      'already closed',
    )
  })

  it('sends no deposit, and cancels the intent, when the caller cancels as the guard allows the swap', async () => {
    const caller = new AbortController()
    const reason = new Error('gave up')
    const guard = guardFor()
    const aborting: SpendGuard = {
      ...guard,
      authorize: async (request, signal) => {
        const entry = await guard.authorize(request, signal)
        if (request.action === 'swap') caller.abort(reason)
        return entry
      },
    }
    const error = await failure(payWith(aborting)({ signal: caller.signal }))
    const id = swapApi.calls.created[0]?.id
    expect(error).toBe(reason)
    expect(error).toMatchObject({ swapIntentId: id, swapCancelled: true })
    expect(chain.state.deposits).toHaveLength(0)
    expect(swapApi.calls.cancelled).toEqual([id])
    expect((await ledger()).at(-1)).toMatchObject({
      record: 'swap-ended',
      swapIntentId: id,
      status: 'withdrawn',
    })
  })

  it('leaves an error that is not a kit error untouched on the tGBP path, as before', async () => {
    seller = fakeSeller(chain, {
      asset: TGBP.address,
      amount: (10n ** 16n).toString(),
      extra: { assetTransferMethod: 'permit2', ...TGBP_EIP712_DOMAIN },
    })
    const caller = new AbortController()
    const reason = { why: 'gave up' }
    const guard = guardFor()
    const aborting: SpendGuard = {
      ...guard,
      authorize: async (request, signal) => {
        const entry = await guard.authorize(request, signal)
        caller.abort(reason)
        return entry
      },
    }
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: chain.walletClient,
      maxPencePerRequest: 10,
      token: TGBP,
      guard: aborting,
      fetch: seller.fetch,
      receipts: new ReceiptLedger({
        path: join(dir, 'receipts.jsonl'),
        keyPath: join(dir, 'receipt-key.pem'),
      }),
      usdcSwap: { swap: swapApi.swap, pollIntervalMs: 20 },
      api,
    })
    const error = await failure(fetchPaid(PAID_URL, { signal: caller.signal }, REASON))
    expect(error).toBe(reason)
    // The receipt notes ride only on a kit error, as on the tGBP path before the swap existed.
    expect(reason).toEqual({ why: 'gave up' })
    expect(swapApi.calls.quotes).toHaveLength(0)
  })

  it('refuses a swap whose deposit is over the call limit, minimum included, before it registers one', async () => {
    swapApi = fakeSwap(chain, { minimumUsd: '1' })
    const error = await failure(
      payWith(guardFor(policy(undefined, { perTransferCap: '1', dailyCap: '1' })))(),
    )
    expect(isTgbpKitError(error, 'PAYMENT_OVER_LIMIT') && error.details).toMatchObject({
      amount: 8n * 10n ** 17n,
      limit: 10n ** 17n,
    })
    // Only the swap under the minimum, which the service refused, was asked for.
    expect(swapApi.calls.created.map((body) => body.sourceRawAmount)).toEqual([
      (4n * 10n ** 16n).toString(),
    ])
    expect(swapApi.calls.cancelled).toHaveLength(0)
    expect(chain.state.deposits).toHaveLength(0)
    // No swap leg was recorded: only the payment.
    expect((await ledger()).map((entry) => entry.action)).toEqual(['x402'])
  })

  it("refuses a swap whose deposit, the firm quote's buffer included, is over the call limit, before it registers one", async () => {
    // 0.04 tGBP fits a 4p limit, but the 5% buffer takes the deposit to 0.042.
    swapApi = fakeSwap(chain, { bufferBps: 500 })
    const error = await failure(payWith(guardFor(), 4)())
    expect(isTgbpKitError(error, 'PAYMENT_OVER_LIMIT') && error.details).toMatchObject({
      amount: 42n * 10n ** 15n,
      limit: 4n * 10n ** 16n,
    })
    expect(swapApi.calls.created).toHaveLength(0)
    expect(swapApi.calls.cancelled).toHaveLength(0)
    expect(chain.state.deposits).toHaveLength(0)
  })

  it.each([501, -1, 1.5, '5'])(
    'refuses a firm-quote buffer of %s before any swap',
    async (bufferBps) => {
      swapApi = fakeSwap(chain, { bufferBps })
      const error = await failure(payWith(guardFor())())
      expect(isTgbpKitError(error, 'SWAP_FAILED') && error.details.firmQuoteBufferBps).toBe(
        bufferBps,
      )
      expect(swapApi.calls.created).toHaveLength(0)
    },
  )

  it("takes the swap service's minimum from getLimits when the refusal names none", async () => {
    swapApi = fakeSwap(chain, { minimumUsd: '1', minimumInRefusal: false })
    await payWith(guardFor(policy(undefined, { perTransferCap: '1', dailyCap: '1' })), 100)()
    expect(chain.state.deposits).toEqual([{ to: getAddress(DEPOSIT), amount: 8n * 10n ** 17n }])
  })

  it('throws the refusal, noting why, when getLimits fails', async () => {
    swapApi = fakeSwap(chain, { minimumUsd: '1', minimumInRefusal: false })
    swapApi.fail.limits = () => {
      throw new Error('limits down')
    }
    const error = await failure(payWith(guardFor(), 100)())
    expect(isTgbpKitError(error, 'API_ERROR') && error.details).toMatchObject({
      apiCode: 'transaction_minimum_not_met',
      limitsError: 'limits down',
    })
    expect(swapApi.calls.created).toHaveLength(1)
  })

  it('retries no swap the API refused for another reason', async () => {
    const refusal = new TgbpKitError('API_ERROR', 'POST /api/swap-intents failed with 400', {
      details: { status: 400, apiCode: 'validation_error' },
    })
    swapApi.fail.tamper = () => {
      throw refusal
    }
    expect(await failure(payWith(guardFor(), 100)())).toBe(refusal)
    expect(swapApi.calls.created).toHaveLength(1)
  })

  it('keeps the refusal as the cause when the minimum swap fails too', async () => {
    swapApi = fakeSwap(chain, { minimumUsd: '1' })
    let creates = 0
    swapApi.fail.tamper = (intent) => {
      creates += 1
      if (creates === 1) intent.recipientAddress = PAY_TO
    }
    const error = await failure(payWith(guardFor(), 100)())
    expect(isTgbpKitError(error, 'SWAP_FAILED') && error.details).toMatchObject({
      minimumUsdc: '1',
      retryCode: 'SWAP_FAILED',
    })
    expect(isTgbpKitError((error as Error).cause, 'API_ERROR')).toBe(true)
  })

  it('refuses an intent that does not match the request, and cancels it', async () => {
    swapApi.fail.tamper = (intent) => {
      intent.recipientAddress = PAY_TO
    }
    const error = await failure(payWith(guardFor())())
    expect(isTgbpKitError(error, 'SWAP_FAILED') && error.details).toMatchObject({
      mismatch: 'recipient',
      swapIntentId: swapApi.calls.created[0]?.id,
      swapCancelled: true,
    })
    expect(chain.state.deposits).toHaveLength(0)
  })

  it.each([
    ['not active', { status: 'risk_hold' }, /risk_hold/],
    ['on no chain', { chainId: undefined }, /undefined, not base/],
    ['for another token', { tokenAddress: PAY_TO }, /not tGBP/],
    ['with no status', { status: undefined }, /undefined, not active/],
    ['with no token', { tokenAddress: undefined }, /not tGBP/],
  ])('refuses a deposit session %s before any swap', async (_, change, message) => {
    swapApi.fail.session = {
      depositAddress: DEPOSIT,
      chainId: 'base',
      status: 'active',
      tokenAddress: TGBP.address,
      ...change,
    }
    const error = await failure(payWith(guardFor())())
    expect(isTgbpKitError(error, 'SWAP_FAILED')).toBe(true)
    expect((error as Error).message).toMatch(message)
    expect(swapApi.calls.created).toHaveLength(0)
  })

  it('refuses to pay around a tGBP offer it cannot accept, in USDC', async () => {
    seller = fakeSeller(chain, {}, [
      {
        scheme: 'exact',
        network: `eip155:${USDC_BASE.chainId}`,
        asset: TGBP.address,
        amount: '1',
        payTo: PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: 'wrong', version: '1', assetTransferMethod: 'permit2' },
      },
    ])
    const error = await failure(payWith(guardFor())())
    expect(isTgbpKitError(error, 'PAYMENT_NOT_OFFERED')).toBe(true)
    expect(swapApi.calls.quotes).toHaveLength(0)
  })
})
