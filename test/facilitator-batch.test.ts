/**
 * The facilitator's batch-settlement voucher store (facilitator/worker/batch.ts):
 * the spec's facilitator-managed mode on top of the library scheme. The
 * library's own chain calls (its verify and its deposit, claim and settle
 * transactions) are stubbed, so these tests pin what the facilitator adds:
 * the watermark, reservations, the claim triggers, the payer cap and failure
 * handling. The live run on Base Sepolia is examples/x402-batch.
 */
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import type { BatchSettlementFacilitatorEvmSigner, ChannelConfig } from '@x402/evm'
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/facilitator'
import { type Address, concat, getAddress, type Hex, pad, parseUnits } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import {
  BadLimits,
  CLAIM_RETRY_MS,
  defaultLimits,
  parseLimits,
  REASONS,
  type SellerLimits,
  TgbpBatchSettlementScheme,
  WITHDRAW_DELAY_SECS,
} from '../facilitator/worker/batch.js'
import {
  createTgbpFacilitator,
  type FacilitatorStorage,
  type HandleDeps,
  handle,
  StoragePendingSettlements,
  StorageSettledPayments,
  UNSETTLED_PATH,
} from '../facilitator/worker/facilitator.js'
import { getEvmToken } from '../src/registry/index.js'

const TOKEN = getEvmToken('base-sepolia')
const NETWORK = `eip155:${TOKEN.chainId}` as const
const GAS_KEY = '0x00000000000000000000000000000000000000A1' as const
const SELLER = getAddress('0x00000000000000000000000000000000000000b0')
const OTHER_SELLER = getAddress('0x00000000000000000000000000000000000000b1')
const PAYER_A = getAddress('0x000000000000000000000000000000000000a00a')
const PAYER_B = getAddress('0x000000000000000000000000000000000000b00b')
const REFUND_KEY = getAddress('0x00000000000000000000000000000000000000ee')
const PENNY = parseUnits('0.01', TOKEN.decimals)
const BEARER = 'secret-token'
const authorizer = privateKeyToAccount(generatePrivateKey())

const signer = {
  getAddresses: () => [GAS_KEY],
} as unknown as BatchSettlementFacilitatorEvmSigner

function memoryStorage(): FacilitatorStorage & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return {
    map,
    async get<T>(key: string) {
      // A copy, as Durable Object storage returns: a record changed in memory is not saved.
      return structuredClone(map.get(key)) as T | undefined
    },
    async put<T>(key: string, value: T) {
      map.set(key, structuredClone(value))
    },
    async delete(key: string) {
      return map.delete(key)
    },
  }
}

/** What the stubbed chain reports per channel. */
type ChainChannel = { balance: bigint; totalClaimed: bigint; withdrawRequestedAt: number }

function channel(payer: Address, receiver = SELLER, n = 1): ChannelConfig & { id: Hex } {
  return {
    id: pad(`0x${payer.slice(-8)}${receiver.slice(-4)}0${n}`, { size: 32 }),
    payer,
    payerAuthorizer: payer,
    receiver,
    receiverAuthorizer: authorizer.address,
    token: TOKEN.address,
    withdrawDelay: WITHDRAW_DELAY_SECS,
    salt: concat([pad(`0x0${n}`, { size: 12 }), REFUND_KEY]),
  }
}

function requirements(
  amount: bigint,
  payTo: Address = SELLER,
  extra: Record<string, unknown> = {},
): PaymentRequirements {
  return {
    scheme: 'batch-settlement',
    network: NETWORK,
    asset: TOKEN.address,
    amount: amount.toString(),
    payTo,
    maxTimeoutSeconds: 300,
    extra: {
      receiverAuthorizer: authorizer.address,
      withdrawDelay: WITHDRAW_DELAY_SECS,
      voucherManager: 'facilitator',
      refundAuthorizer: REFUND_KEY,
      name: 'tGBP',
      version: '1',
      assetTransferMethod: 'permit2',
      ...extra,
    },
  }
}

function payment(
  ch: ReturnType<typeof channel>,
  maxClaimable: bigint,
  price: bigint,
  inner: Record<string, unknown> = {},
): PaymentPayload {
  return {
    x402Version: 2,
    accepted: requirements(price, ch.receiver),
    payload: {
      type: 'voucher',
      channelConfig: ch,
      voucher: {
        channelId: ch.id,
        maxClaimableAmount: maxClaimable.toString(),
        signature: `0x${maxClaimable.toString(16).padStart(130, '0')}`,
      },
      ...inner,
    },
  } as unknown as PaymentPayload
}

let chain: Map<Hex, ChainChannel>
let clock: number
let wakes: number[]
let failClaims: (claims: Array<{ voucher: { channel: { payer: string } } }>) => boolean
let verifySpy: MockInstance<BatchSettlementEvmScheme['verify']>
let settleSpy: MockInstance<BatchSettlementEvmScheme['settle']>

beforeEach(() => {
  chain = new Map()
  clock = 1_000_000
  wakes = []
  failClaims = () => false
  verifySpy = vi
    .spyOn(BatchSettlementEvmScheme.prototype, 'verify')
    .mockImplementation(async (payload) => {
      const p = payload.payload as { channelConfig: ChannelConfig & { id: Hex } }
      const id = p.channelConfig.id
      const c = chain.get(id) ?? { balance: 0n, totalClaimed: 0n, withdrawRequestedAt: 0 }
      return {
        isValid: true,
        payer: p.channelConfig.payer,
        extra: {
          channelId: id,
          balance: c.balance.toString(),
          totalClaimed: c.totalClaimed.toString(),
          withdrawRequestedAt: c.withdrawRequestedAt,
          refundNonce: '0',
        },
      }
    })
  settleSpy = vi
    .spyOn(BatchSettlementEvmScheme.prototype, 'settle')
    .mockImplementation(async (payload, req): Promise<SettleResponse> => {
      const p = payload.payload as Record<string, unknown>
      if (p.type === 'claim') {
        const claims = p.claims as Array<{
          voucher: { channel: ChannelConfig & { id: Hex } }
          totalClaimed: string
        }>
        if (failClaims(claims)) {
          return {
            success: false,
            errorReason: 'invalid_batch_settlement_evm_claim_simulation_failed',
            transaction: '',
            network: req.network,
          }
        }
        for (const c of claims) {
          const state = chain.get(c.voucher.channel.id) as ChainChannel
          state.totalClaimed = BigInt(c.totalClaimed)
        }
        return { success: true, transaction: '0xc1a1', network: req.network }
      }
      if (p.type === 'settle') {
        return { success: true, transaction: '0x5e77', network: req.network, amount: '1' }
      }
      if (p.type === 'deposit') {
        const config = p.channelConfig as ChannelConfig & { id: Hex }
        const amount = BigInt((p.deposit as { amount: string }).amount)
        const state = chain.get(config.id) ?? {
          balance: 0n,
          totalClaimed: 0n,
          withdrawRequestedAt: 0,
        }
        state.balance += amount
        chain.set(config.id, state)
        return {
          success: true,
          transaction: '0xdeb0',
          network: req.network,
          payer: config.payer,
          amount: amount.toString(),
          extra: {
            channelState: {
              channelId: config.id,
              balance: state.balance.toString(),
              totalClaimed: state.totalClaimed.toString(),
              withdrawRequestedAt: 0,
              refundNonce: '0',
            },
          },
        }
      }
      throw new Error(`unexpected ${String(p.type)}`)
    })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function fund(ch: ReturnType<typeof channel>, balance = 100n * PENNY): void {
  chain.set(ch.id, { balance, totalClaimed: 0n, withdrawRequestedAt: 0 })
}

function scheme(
  limits: Partial<SellerLimits> = {},
  storage = memoryStorage(),
): TgbpBatchSettlementScheme & { storage: ReturnType<typeof memoryStorage> } {
  const s = new TgbpBatchSettlementScheme(signer, new StoragePendingSettlements(storage), {
    authorizer,
    storage,
    token: TOKEN.address,
    limits: () => ({ ...defaultLimits(TOKEN.decimals), ...limits }),
    wake: async (at) => {
      wakes.push(at)
    },
    now: () => clock,
  })
  return Object.assign(s, { storage })
}

const serialize = <T>(run: () => Promise<T>) => run()

/** Verify then settle one payment, as a facilitator-managed seller does. */
async function pay(
  s: TgbpBatchSettlementScheme,
  ch: ReturnType<typeof channel>,
  charged: bigint,
  price = PENNY,
): Promise<SettleResponse> {
  const pmt = payment(ch, charged + price, price)
  const verified = await s.verify(pmt, requirements(price, ch.receiver))
  expect(verified.isValid, verified.invalidReason).toBe(true)
  const inner = { ...(pmt.payload as object), pendingId: verified.extra?.pendingId }
  return s.settle({ ...pmt, payload: inner } as PaymentPayload, requirements(price, ch.receiver))
}

function claimCalls(): Array<Array<{ voucher: { channel: ChannelConfig }; totalClaimed: string }>> {
  return settleSpy.mock.calls
    .map(([payload]) => payload.payload as { type: string; claims?: never })
    .filter((p) => p.type === 'claim')
    .map((p) => p.claims as never)
}

describe('batch-settlement /supported', () => {
  it('offers facilitator-managed vouchers, with its authorizer and withdrawal delay, and no delegated refunds', () => {
    const supported = createTgbpFacilitator(
      signer as never,
      TOKEN,
      new StoragePendingSettlements(memoryStorage()),
      scheme(),
    ).getSupported()
    const kind = supported.kinds.find((k) => k.scheme === 'batch-settlement')
    expect(kind?.network).toBe(NETWORK)
    expect(kind?.extra).toEqual({
      receiverAuthorizer: authorizer.address,
      delegatedRefund: false,
      voucherManager: ['server', 'facilitator'],
      withdrawDelay: WITHDRAW_DELAY_SECS,
    })
  })

  it('serves self-managed sellers only when it has no authorizer key', async () => {
    const plain = new TgbpBatchSettlementScheme(
      signer,
      new StoragePendingSettlements(memoryStorage()),
    )
    const supported = createTgbpFacilitator(
      signer as never,
      TOKEN,
      new StoragePendingSettlements(memoryStorage()),
      plain,
    ).getSupported()
    expect(supported.kinds.find((k) => k.scheme === 'batch-settlement')?.extra).toBeUndefined()
    const ch = channel(PAYER_A)
    expect(await plain.verify(payment(ch, PENNY, PENNY), requirements(PENNY))).toEqual({
      isValid: false,
      invalidReason: REASONS.voucherManager,
    })
    // A self-managed payload goes to the library untouched.
    await plain.verify(
      payment(ch, PENNY, PENNY),
      requirements(PENNY, SELLER, { voucherManager: 'server' }),
    )
    expect(verifySpy).toHaveBeenCalledTimes(1)
  })
})

describe('batch-settlement verify', () => {
  it('passes a voucher at once, with the watermark and a reservation, and settles nothing', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const verified = await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))
    expect(verified).toMatchObject({
      isValid: true,
      payer: PAYER_A,
      extra: {
        channelId: ch.id,
        balance: (100n * PENNY).toString(),
        totalClaimed: '0',
        withdrawRequestedAt: 0,
        refundNonce: '0',
        chargedCumulativeAmount: '0',
      },
    })
    expect(verified.extra?.pendingId).toMatch(/^0x[0-9a-f]{32}$/)
    expect(settleSpy).not.toHaveBeenCalled()
    expect(s.storage.map.size).toBe(0)
  })

  it('refuses a voucher that does not sign for the charged total plus the price, and says where it stands', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    const stale = await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))
    expect(stale).toMatchObject({
      isValid: false,
      invalidReason: REASONS.cumulativeMismatch,
      extra: {
        channelState: { channelId: ch.id, chargedCumulativeAmount: PENNY.toString() },
        voucherState: { signedMaxClaimable: PENNY.toString() },
      },
    })
  })

  it('refuses a client pendingId or cancel, a price that differs from what was accepted, and a channel not bound to the seller refund key', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const reason = async (pmt: PaymentPayload, req = requirements(PENNY)) =>
      (await s.verify(pmt, req)).invalidReason
    expect(await reason(payment(ch, PENNY, PENNY, { pendingId: '0x1' }))).toBe(
      REASONS.unexpectedPendingId,
    )
    expect(await reason(payment(ch, PENNY, PENNY, { cancel: true }))).toBe(REASONS.unexpectedCancel)
    expect(await reason(payment(ch, PENNY, PENNY), requirements(2n * PENNY))).toBe(
      REASONS.amountMismatch,
    )
    expect(
      await reason(
        payment(ch, PENNY, PENNY),
        requirements(PENNY, SELLER, { refundAuthorizer: undefined }),
      ),
    ).toBe(REASONS.refundAuthorizer)
    const unbound = { ...ch, salt: pad('0x01', { size: 32 }) }
    expect(await reason(payment(unbound, PENNY, PENNY))).toBe(REASONS.refundAuthorizer)
  })

  it('refuses a new charge while the payer is withdrawing, and asks for a claim now', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    ;(chain.get(ch.id) as ChainChannel).withdrawRequestedAt = 123
    wakes = []
    const refused = await s.verify(payment(ch, 2n * PENNY, PENNY), requirements(PENNY))
    expect(refused.invalidReason).toBe(REASONS.withdrawalPending)
    expect(wakes).toEqual([clock])
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
  })

  it('holds the channel for one request at a time until its settle or cancel', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const pmt = payment(ch, PENNY, PENNY)
    const first = await s.verify(pmt, requirements(PENNY))
    expect((await s.verify(pmt, requirements(PENNY))).invalidReason).toBe(REASONS.channelBusy)
    const wrong = { ...pmt, payload: { ...(pmt.payload as object), pendingId: '0xbad' } }
    expect((await s.settle(wrong as PaymentPayload, requirements(PENNY))).errorReason).toBe(
      REASONS.pendingIdMismatch,
    )
    const cancel = {
      ...pmt,
      payload: { ...(pmt.payload as object), pendingId: first.extra?.pendingId, cancel: true },
    }
    expect(await s.settle(cancel as PaymentPayload, requirements(0n))).toMatchObject({
      success: true,
      transaction: '',
    })
    expect(s.storage.map.size).toBe(0)
    expect((await s.verify(pmt, requirements(PENNY))).isValid).toBe(true)
  })

  it('lets a reservation lapse, so a seller that never settles does not block the payer', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))
    clock += 60_001
    expect((await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))).isValid).toBe(true)
  })
})

describe('batch-settlement settle', () => {
  it("commits a voucher with no transaction, in the spec's voucher-only payment response", async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const settled = await pay(s, ch, 0n)
    expect(settled).toEqual({
      success: true,
      transaction: '',
      network: NETWORK,
      payer: PAYER_A,
      amount: '',
      extra: {
        chargedAmount: PENNY.toString(),
        chargeCount: 1,
        channelState: {
          channelId: ch.id,
          balance: (100n * PENNY).toString(),
          totalClaimed: '0',
          withdrawRequestedAt: 0,
          refundNonce: '0',
          chargedCumulativeAmount: PENNY.toString(),
        },
      },
    })
    expect(settleSpy).not.toHaveBeenCalled()
  })

  it('charges less than the price when the seller settles less, and never more', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const pmt = payment(ch, PENNY, PENNY)
    expect((await s.settle(pmt, requirements(2n * PENNY))).errorReason).toBe(
      REASONS.chargeAboveAccepted,
    )
    const settled = await s.settle(pmt, requirements(PENNY / 2n))
    expect(settled.extra).toMatchObject({
      chargedAmount: (PENNY / 2n).toString(),
      channelState: { chargedCumulativeAmount: (PENNY / 2n).toString() },
    })
    // The next voucher signs from the charged total, not the signed ceiling.
    expect(
      (await s.verify(payment(ch, PENNY / 2n + PENNY, PENNY), requirements(PENNY))).isValid,
    ).toBe(true)
  })

  it('does not commit a repeated settle twice', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const pmt = payment(ch, PENNY, PENNY)
    expect((await s.settle(pmt, requirements(PENNY))).success).toBe(true)
    expect(await s.settle(pmt, requirements(PENNY))).toMatchObject({
      success: false,
      errorReason: REASONS.cumulativeMismatch,
    })
    expect((await s.unsettled(SELLER)).channels[0]?.chargedCumulativeAmount).toBe(PENNY.toString())
  })

  it('opens a channel with a deposit and commits its first charge in the same settle', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    const pmt = payment(ch, PENNY, PENNY, {
      type: 'deposit',
      deposit: { amount: '500', authorization: {} },
    })
    const settled = await s.settle(pmt, requirements(PENNY))
    expect(settled).toMatchObject({
      success: true,
      transaction: '0xdeb0',
      amount: '500',
      extra: {
        chargedAmount: PENNY.toString(),
        chargeCount: 1,
        channelState: { balance: '500', chargedCumulativeAmount: PENNY.toString() },
      },
    })
  })

  it('records a cooperative refund, whose transaction claims every charge first', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    await pay(s, ch, PENNY)
    settleSpy.mockImplementationOnce(async (_payload, req) => ({
      success: true,
      transaction: '0x4ef0',
      network: req.network,
      amount: (98n * PENNY).toString(),
      extra: {
        channelState: {
          channelId: ch.id,
          balance: (2n * PENNY).toString(),
          totalClaimed: (2n * PENNY).toString(),
          withdrawRequestedAt: 0,
          refundNonce: '1',
        },
      },
    }))
    const refund = payment(ch, 2n * PENNY, 0n, { type: 'refund' })
    const settled = await s.settle(refund, requirements(0n))
    expect(settled).toMatchObject({
      success: true,
      transaction: '0x4ef0',
      extra: { chargeCount: 0, channelState: { chargedCumulativeAmount: (2n * PENNY).toString() } },
    })
    expect((await s.unsettled(SELLER)).channels).toEqual([])
  })
})

describe('batch-settlement claims', () => {
  it("claims a seller's payments from several payers in one transaction once the value limit is reached, then sweeps once", async () => {
    const s = scheme({ claimAt: 50n * PENNY })
    const a = channel(PAYER_A)
    const b = channel(PAYER_B)
    const elsewhere = channel(PAYER_A, OTHER_SELLER)
    fund(a)
    fund(b)
    fund(elsewhere)
    await pay(s, elsewhere, 0n)
    for (let i = 0n; i < 25n; i++) await pay(s, a, i * PENNY)
    for (let i = 0n; i < 24n; i++) await pay(s, b, i * PENNY)
    expect(wakes.every((at) => at > clock)).toBe(true)
    await pay(s, b, 24n * PENNY)
    expect(wakes.at(-1)).toBe(clock)

    await s.claimDue(serialize, NETWORK)
    const claims = claimCalls()
    expect(claims).toHaveLength(1)
    expect(claims[0]?.map((c) => [c.voucher.channel.payer, c.totalClaimed])).toEqual([
      [PAYER_A, (25n * PENNY).toString()],
      [PAYER_B, (25n * PENNY).toString()],
    ])
    const sweeps = settleSpy.mock.calls.filter(
      ([p]) => (p.payload as { type: string }).type === 'settle',
    )
    expect(sweeps.map(([p]) => p.payload)).toEqual([
      { type: 'settle', receiver: SELLER, token: TOKEN.address },
    ])
    expect((await s.unsettled(SELLER)).channels).toEqual([])
    // The other seller is under its limits and waits.
    expect((await s.unsettled(OTHER_SELLER)).channels).toHaveLength(1)
  })

  it('claims once the oldest unsettled payment reaches the time limit', async () => {
    const s = scheme({ claimAfterSecs: 600 })
    const ch = channel(PAYER_A)
    fund(ch)
    const start = clock
    await pay(s, ch, 0n)
    expect(wakes.at(-1)).toBe(start + 600_000)
    clock += 300_000
    await pay(s, ch, PENNY)
    expect(wakes.at(-1)).toBe(start + 600_000)
    expect(await s.claimDue(serialize, NETWORK)).toBe(start + 600_000)
    expect(claimCalls()).toHaveLength(0)
    clock = start + 600_000
    expect(await s.claimDue(serialize, NETWORK)).toBeUndefined()
    expect(claimCalls()[0]?.map((c) => c.totalClaimed)).toEqual([(2n * PENNY).toString()])
  })

  it('refuses a payer once what it owes the seller unsettled would pass the cap, across its channels, until the batch settles', async () => {
    const s = scheme({ maxUnsettledPerPayer: 3n * PENNY })
    const first = channel(PAYER_A, SELLER, 1)
    const second = channel(PAYER_A, SELLER, 2)
    const other = channel(PAYER_B)
    fund(first)
    fund(second)
    fund(other)
    await pay(s, first, 0n)
    await pay(s, first, PENNY)
    await pay(s, second, 0n)
    wakes = []
    const refused = await s.verify(payment(second, 2n * PENNY, PENNY), requirements(PENNY))
    expect(refused).toMatchObject({ isValid: false, invalidReason: REASONS.unsettledCap })
    expect(wakes).toEqual([clock])
    // Another payer is not held up.
    await pay(s, other, 0n)

    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
    expect((await s.verify(payment(second, 2n * PENNY, PENNY), requirements(PENNY))).isValid).toBe(
      true,
    )
  })

  it('keeps a failed batch unsettled and visible to the seller, and claims it once on retry', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    failClaims = () => true
    const next = await s.claimDue(serialize, NETWORK)
    expect(next).toBe(clock + CLAIM_RETRY_MS)
    const owed = await s.unsettled(SELLER)
    expect(owed.channels).toEqual([
      {
        channelId: ch.id,
        payer: PAYER_A,
        chargedCumulativeAmount: PENNY.toString(),
        totalClaimed: '0',
        unsettled: PENNY.toString(),
        charges: [{ at: clock, amount: PENNY.toString(), cumulative: PENNY.toString() }],
        lastClaimError: {
          at: clock,
          reason: 'invalid_batch_settlement_evm_claim_simulation_failed',
          attempts: 1,
        },
      },
    ])
    expect(
      settleSpy.mock.calls.some(([p]) => (p.payload as { type: string }).type === 'settle'),
    ).toBe(false)

    // A payment while the claim waits stays unsettled after the retry claims the first.
    await pay(s, ch, PENNY)
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
    failClaims = () => false
    clock += CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    const claims = claimCalls()
    expect(claims).toHaveLength(2)
    // The retry claims to the cumulative total: the contract pays the difference once.
    expect(claims.map((c) => c[0]?.totalClaimed)).toEqual([
      PENNY.toString(),
      (2n * PENNY).toString(),
    ])
    expect(chain.get(ch.id)?.totalClaimed).toBe(2n * PENNY)
    expect((await s.unsettled(SELLER)).channels).toEqual([])
  })

  it('splits a failing batch to settle the payers it can and keep the one it cannot', async () => {
    const s = scheme({ claimAt: PENNY })
    const good = channel(PAYER_A)
    const bad = channel(PAYER_B)
    fund(good)
    fund(bad)
    await pay(s, good, 0n)
    await pay(s, bad, 0n)
    failClaims = (claims) => claims.some((c) => c.voucher.channel.payer === PAYER_B)
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls().map((c) => c.length)).toEqual([2, 1, 1])
    const left = (await s.unsettled(SELLER)).channels
    expect(left.map((c) => [c.payer, c.lastClaimError?.attempts])).toEqual([[PAYER_B, 1]])
  })

  it('keeps a charge committed while its claim is in flight for the next claim', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = <T>(run: () => Promise<T>) => gate.then(run)
    const running = s.claimDue(slow, NETWORK)
    await pay(s, ch, PENNY)
    release()
    await running
    const left = (await s.unsettled(SELLER)).channels
    expect(left.map((c) => [c.totalClaimed, c.unsettled])).toEqual([
      [PENNY.toString(), PENNY.toString()],
    ])
  })
})

describe('parseLimits', () => {
  const decimals = TOKEN.decimals
  it('uses £1, one hour and £5 when unset', () => {
    expect(parseLimits(undefined, decimals)(SELLER)).toEqual({
      claimAt: parseUnits('1', decimals),
      claimAfterSecs: 3600,
      maxUnsettledPerPayer: parseUnits('5', decimals),
    })
  })

  it('sets limits per seller over a default, in any letter case', () => {
    const limits = parseLimits(
      JSON.stringify({
        default: { claimAfterSecs: 900 },
        [SELLER.toLowerCase()]: { claimAtGbp: '0.25', maxUnsettledPerPayerGbp: '2' },
      }),
      decimals,
    )
    expect(limits(SELLER)).toEqual({
      claimAt: parseUnits('0.25', decimals),
      claimAfterSecs: 900,
      maxUnsettledPerPayer: parseUnits('2', decimals),
    })
    expect(limits(OTHER_SELLER)).toEqual({ ...defaultLimits(decimals), claimAfterSecs: 900 })
  })

  it('refuses bad JSON, unknown keys, bad amounts and a claim interval near the withdrawal delay', () => {
    for (const raw of [
      'nope',
      '[]',
      '{"default": {"claimAt": "1"}}',
      '{"default": {"claimAtGbp": 1}}',
      '{"default": {"claimAtGbp": "0"}}',
      `{"default": {"claimAfterSecs": ${WITHDRAW_DELAY_SECS}}}`,
      '{"default": {"claimAfterSecs": 30}}',
      '{"not-an-address": {}}',
    ]) {
      expect(() => parseLimits(raw, decimals), raw).toThrow(BadLimits)
    }
  })
})

describe('handle with batch-settlement', () => {
  function deps(s: TgbpBatchSettlementScheme, overrides: Partial<HandleDeps> = {}): HandleDeps {
    return {
      facilitator: async () =>
        createTgbpFacilitator(
          signer as never,
          TOKEN,
          new StoragePendingSettlements(memoryStorage()),
          s,
        ),
      authToken: BEARER,
      token: TOKEN,
      serialize: vi.fn((run) => run()),
      settled: new StorageSettledPayments(memoryStorage()),
      unsettled: (payTo) => s.unsettled(payTo),
      ...overrides,
    }
  }
  const post = (path: string, body: unknown) =>
    new Request(`https://facilitator${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BEARER}` },
      body: JSON.stringify(body),
    })

  it('commits a voucher without the settlement queue or the settled-payment cache, and queues a deposit', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const d = deps(s)
    const voucher = payment(ch, PENNY, PENNY)
    const body = { paymentPayload: voucher, paymentRequirements: requirements(PENNY) }
    expect(await (await handle(post('/settle', body), d)).json()).toMatchObject({ success: true })
    expect(d.serialize).not.toHaveBeenCalled()
    // A repeat is refused by the watermark, not answered from a cache.
    expect(await (await handle(post('/settle', body), d)).json()).toMatchObject({
      success: false,
      errorReason: REASONS.cumulativeMismatch,
    })

    const deposit = payment(channel(PAYER_B), PENNY, PENNY, {
      type: 'deposit',
      deposit: { amount: '500', authorization: {} },
    })
    await handle(
      post('/settle', { paymentPayload: deposit, paymentRequirements: requirements(PENNY) }),
      d,
    )
    expect(d.serialize).toHaveBeenCalledTimes(1)
  })

  it('lists a seller its unsettled payments for the bearer token only', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    const get = (query: string, auth = `Bearer ${BEARER}`) =>
      handle(
        new Request(`https://facilitator${UNSETTLED_PATH}${query}`, {
          headers: { authorization: auth },
        }),
        deps(s),
      )
    expect((await get(`?payTo=${SELLER}`, 'Bearer wrong')).status).toBe(401)
    expect((await get('?payTo=nope')).status).toBe(400)
    const listed = await (await get(`?payTo=${SELLER}`)).json()
    expect(listed).toMatchObject({
      payTo: SELLER,
      channels: [{ payer: PAYER_A, unsettled: PENNY.toString() }],
    })
    const none = await handle(
      new Request(`https://facilitator${UNSETTLED_PATH}?payTo=${SELLER}`, {
        headers: { authorization: `Bearer ${BEARER}` },
      }),
      deps(s, { unsettled: undefined }),
    )
    expect(none.status).toBe(404)
  })
})

describe('batch-settlement edge cases', () => {
  it('does not let a channel waiting out a failed claim force early claims of the others', async () => {
    const s = scheme({ claimAt: 10n * PENNY, claimAfterSecs: 600 })
    const stuck = channel(PAYER_A)
    const fresh = channel(PAYER_B)
    fund(stuck)
    fund(fresh)
    await pay(s, stuck, 0n)
    clock += 600_000
    failClaims = (claims) => claims.some((c) => c.voucher.channel.payer === PAYER_A)
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
    await pay(s, fresh, 0n)
    // The stuck channel is old, but it waits for its retry; the fresh one is under its limits.
    expect(await s.claimDue(serialize, NETWORK)).toBe(clock + CLAIM_RETRY_MS)
    expect(claimCalls()).toHaveLength(1)
  })

  it('refuses a malformed price rather than throwing', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const pmt = payment(ch, PENNY, PENNY)
    const bad = { ...requirements(PENNY), amount: '-1' }
    expect((await s.verify({ ...pmt, accepted: bad }, bad)).invalidReason).toBe(
      REASONS.amountMismatch,
    )
    expect((await s.settle(pmt, { ...requirements(PENNY), amount: '1e3' })).errorReason).toBe(
      REASONS.amountMismatch,
    )
  })

  it('drops zero-price charges at the next run, since there is nothing to claim', async () => {
    const s = scheme({ claimAfterSecs: 60 })
    const ch = channel(PAYER_A)
    fund(ch)
    expect((await s.settle(payment(ch, PENNY, PENNY), requirements(0n))).success).toBe(true)
    clock += 60_000
    expect(await s.claimDue(serialize, NETWORK)).toBeUndefined()
    expect(claimCalls()).toHaveLength(0)
    expect((await s.unsettled(SELLER)).channels).toEqual([])
  })
})
