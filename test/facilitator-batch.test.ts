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
import { computeChannelId } from '@x402/evm/batch-settlement'
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/facilitator'
import { type Address, concat, getAddress, type Hex, pad, parseUnits } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import {
  BadLimits,
  type ChannelRecord,
  CLAIM_RETRY_MS,
  defaultLimits,
  type ManagedOptions,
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
  // The contract's channels(id) read, which a claim's read-back uses: [balance, totalClaimed].
  readContract: async (call: { functionName: string; args: [Hex] }) => {
    const c = chain.get(call.args[0])
    if (call.functionName !== 'channels' || !c) throw new Error('no such channel')
    return [c.balance, c.totalClaimed] as const
  },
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
  const config: ChannelConfig = {
    payer,
    payerAuthorizer: payer,
    receiver,
    receiverAuthorizer: authorizer.address,
    token: TOKEN.address,
    withdrawDelay: WITHDRAW_DELAY_SECS,
    salt: concat([pad(`0x0${n}`, { size: 12 }), REFUND_KEY]),
  }
  // The real id, so a claim's rows map to the records they name.
  return { ...config, id: computeChannelId(config, NETWORK) }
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
let alerts: string[]
/** Claimed into each seller's escrow balance and not yet swept out, as the contract keeps it. */
let unswept: Map<string, bigint>
let failClaims: (claims: Array<{ voucher: { channel: { payer: string } } }>) => boolean
let verifySpy: MockInstance<BatchSettlementEvmScheme['verify']>
let settleSpy: MockInstance<BatchSettlementEvmScheme['settle']>

beforeEach(() => {
  chain = new Map()
  clock = 1_000_000
  wakes = []
  alerts = []
  unswept = new Map()
  failClaims = () => false
  verifySpy = vi
    .spyOn(BatchSettlementEvmScheme.prototype, 'verify')
    .mockImplementation(async (payload) => {
      const p = payload.payload as {
        channelConfig: ChannelConfig & { id: Hex }
        voucher?: { channelId: Hex }
      }
      const id = p.channelConfig.id
      const c = chain.get(id) ?? { balance: 0n, totalClaimed: 0n, withdrawRequestedAt: 0 }
      return {
        isValid: true,
        payer: p.channelConfig.payer,
        extra: {
          // The library matches ids in any letter case and echoes the caller's.
          channelId: p.voucher?.channelId ?? id,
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
          const receiver = c.voucher.channel.receiver
          const more = BigInt(c.totalClaimed) - state.totalClaimed
          unswept.set(receiver, (unswept.get(receiver) ?? 0n) + more)
          state.totalClaimed = BigInt(c.totalClaimed)
        }
        return { success: true, transaction: '0xc1a1', network: req.network }
      }
      if (p.type === 'settle') {
        const amount = unswept.get(p.receiver as string) ?? 0n
        if (amount === 0n) {
          return {
            success: false,
            errorReason: 'invalid_batch_settlement_evm_nothing_to_settle',
            transaction: '',
            network: req.network,
          }
        }
        unswept.delete(p.receiver as string)
        return {
          success: true,
          transaction: '0x5e77',
          network: req.network,
          amount: amount.toString(),
        }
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
  overrides: Partial<ManagedOptions> = {},
): TgbpBatchSettlementScheme & { storage: ReturnType<typeof memoryStorage> } {
  const s = new TgbpBatchSettlementScheme(signer, new StoragePendingSettlements(storage), {
    authorizer,
    storage,
    token: TOKEN.address,
    limits: () => ({ ...defaultLimits(TOKEN.decimals), ...limits }),
    wake: async (at) => {
      wakes.push(at)
    },
    alert: async (text) => {
      alerts.push(text)
    },
    now: () => clock,
    ...overrides,
  })
  return Object.assign(s, { storage })
}

const serialize = <T>(run: () => Promise<T>) => run()

/** The settlement queue's error when it is full. */
function busy(): Error {
  const error = new Error('settlement queue is full')
  error.name = 'Busy'
  return error
}

function sweepCalls(): unknown[] {
  return settleSpy.mock.calls
    .map(([payload]) => payload.payload as { type: string })
    .filter((p) => p.type === 'settle')
}

function stored(s: { storage: ReturnType<typeof memoryStorage> }, ch: { id: Hex }) {
  return s.storage.map.get(`bs:ch:${ch.id}`) as ChannelRecord | undefined
}

/** A claim that is sent but whose receipt never comes back. */
function pendingClaim(): void {
  settleSpy.mockImplementationOnce(async (_payload, req) => ({
    success: false,
    errorReason: 'settlement_pending',
    transaction: '0xabc',
    network: req.network,
  }))
}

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

/** The stored rows of what claims paid the seller. */
function paidRows(s: { storage: ReturnType<typeof memoryStorage> }) {
  return [...s.storage.map]
    .filter(([key]) => key.startsWith(`bs:paid:${SELLER}:`))
    .map(
      ([, row]) =>
        row as { at: number; transaction: string; readBack?: boolean; channels: unknown[] },
    )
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

  it('refuses a channel whose withdrawal delay is not the one the claim interval is set inside, and stores nothing', async () => {
    const s = scheme()
    const ch = { ...channel(PAYER_A), withdrawDelay: 3_600 }
    fund(ch)
    const verified = await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))
    expect(verified).toMatchObject({ isValid: false, invalidReason: REASONS.withdrawDelay })
    expect(verified.invalidReason).toMatch(/withdraw_delay_mismatch$/)
    const settled = await s.settle(payment(ch, PENNY, PENNY), requirements(PENNY))
    expect(settled.errorReason).toBe(REASONS.withdrawDelay)
    expect(verifySpy).not.toHaveBeenCalled()
    expect(s.storage.map.size).toBe(0)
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

  it('refuses a managed refund at verify and settle, and stores and sends nothing', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    const before = structuredClone(s.storage.map)
    const refund = payment(ch, PENNY, 0n, { type: 'refund' })
    expect((await s.verify(refund, requirements(0n))).invalidReason).toBe(REASONS.managedRefund)
    expect((await s.settle(refund, requirements(0n))).errorReason).toBe(REASONS.managedRefund)
    expect(s.storage.map).toEqual(before)
    expect(settleSpy).not.toHaveBeenCalled()
  })

  it('refuses a channel id in any letter case but the canonical one, so one voucher is charged once', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const pmt = payment(ch, PENNY, PENNY)
    expect((await s.settle(pmt, requirements(PENNY))).success).toBe(true)
    const upper = `0x${ch.id.slice(2).toUpperCase()}`
    const inner = pmt.payload as { voucher: Record<string, unknown> }
    const replay = {
      ...pmt,
      payload: { ...inner, voucher: { ...inner.voucher, channelId: upper } },
    }
    expect((await s.verify(replay as PaymentPayload, requirements(PENNY))).invalidReason).toBe(
      REASONS.channelIdNotCanonical,
    )
    expect((await s.settle(replay as PaymentPayload, requirements(PENNY))).errorReason).toBe(
      REASONS.channelIdNotCanonical,
    )
    expect(s.storage.map.has(`bs:ch:${upper}`)).toBe(false)
    expect(stored(s, ch)?.charges).toHaveLength(1)
    expect((await s.unsettled(SELLER)).channels.map((c) => c.unsettled)).toEqual([PENNY.toString()])
  })

  it('refuses a channel that names another claim authorizer, and stores nothing', async () => {
    const s = scheme()
    const other = privateKeyToAccount(generatePrivateKey()).address
    const ch = { ...channel(PAYER_A), receiverAuthorizer: other }
    fund(ch)
    expect((await s.verify(payment(ch, PENNY, PENNY), requirements(PENNY))).invalidReason).toBe(
      REASONS.receiverAuthorizer,
    )
    expect((await s.settle(payment(ch, PENNY, PENNY), requirements(PENNY))).errorReason).toBe(
      REASONS.receiverAuthorizer,
    )
    expect(verifySpy).not.toHaveBeenCalled()
    expect(s.storage.map.size).toBe(0)
  })

  it("refuses a caller's claim that names a managed channel, and passes others to the library", async () => {
    const s = scheme()
    const managed = channel(PAYER_A)
    const own = channel(PAYER_B)
    fund(managed)
    fund(own)
    await pay(s, managed, 0n)
    const claim = (ch: ReturnType<typeof channel>) => {
      const req = requirements(0n, SELLER, { voucherManager: 'server' })
      const row = {
        voucher: { channel: ch, maxClaimableAmount: PENNY.toString() },
        signature: '0x01',
        totalClaimed: PENNY.toString(),
      }
      return s.settle(
        { x402Version: 2, accepted: req, payload: { type: 'claim', claims: [row] } } as never,
        req,
      )
    }
    expect((await claim(managed)).errorReason).toBe(REASONS.channelManaged)
    expect(claimCalls()).toHaveLength(0)
    expect((await claim(own)).success).toBe(true)
    expect(claimCalls()).toHaveLength(1)
  })

  it("refuses a caller's refund whose channel or claims name a managed channel", async () => {
    const s = scheme()
    const managed = channel(PAYER_A)
    const own = channel(PAYER_B)
    fund(managed)
    fund(own)
    await pay(s, managed, 0n)
    const req = requirements(0n, SELLER, { voucherManager: 'server' })
    const refund = (ch: ReturnType<typeof channel>, claims: unknown[] = []) =>
      ({
        x402Version: 2,
        accepted: req,
        payload: {
          type: 'refund',
          channelConfig: ch,
          voucher: { channelId: ch.id, maxClaimableAmount: '0', signature: '0x01' },
          claims,
        },
      }) as unknown as PaymentPayload
    const row = { voucher: { channel: managed, maxClaimableAmount: '0' }, signature: '0x01' }
    for (const pmt of [refund(managed), refund(own, [row])]) {
      expect((await s.verify(pmt, req)).invalidReason).toBe(REASONS.channelManaged)
      expect((await s.settle(pmt, req)).errorReason).toBe(REASONS.channelManaged)
    }
    expect(settleSpy).not.toHaveBeenCalled()
    // A refund of a channel the facilitator does not keep goes to the library.
    expect((await s.verify(refund(own), req)).isValid).toBe(true)
  })

  it('does not move the claimed total back when a claim lands between the check and the commit', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    const pmt = payment(ch, 2n * PENNY, PENNY)
    const verified = await s.verify(pmt, requirements(PENNY))
    expect(verified.isValid).toBe(true)
    // The settle's check reads the chain before the claim, and the claim lands before the commit.
    const library = verifySpy.getMockImplementation() as BatchSettlementEvmScheme['verify']
    verifySpy.mockImplementationOnce(async (...args) => {
      const read = await library(...args)
      await s.claimDue(serialize, NETWORK)
      return read
    })
    const inner = { ...(pmt.payload as object), pendingId: verified.extra?.pendingId }
    const settled = await s.settle(
      { ...pmt, payload: inner } as PaymentPayload,
      requirements(PENNY),
    )
    expect(settled.success).toBe(true)
    expect(claimCalls()).toHaveLength(1)
    expect(chain.get(ch.id)?.totalClaimed).toBe(PENNY)
    expect(stored(s, ch)?.totalClaimed).toBe(PENNY.toString())
    expect((await s.unsettled(SELLER)).channels).toMatchObject([
      {
        totalClaimed: PENNY.toString(),
        unsettled: PENNY.toString(),
        charges: [{ cumulative: (2n * PENNY).toString() }],
      },
    ])

    // The next claim counts only the charge committed after the first claim.
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(2)
    const claimLog = logged.mock.calls.find(([tag]) => tag === 'batch-claim')
    expect(JSON.parse(claimLog?.[1] as string)).toMatchObject({ amount: PENNY.toString() })
    expect(chain.get(ch.id)?.totalClaimed).toBe(2n * PENNY)
  })

  it('checks the payer cap again at the commit, so two payments on two channels cannot both pass it', async () => {
    const s = scheme({ maxUnsettledPerPayer: PENNY })
    const first = channel(PAYER_A, SELLER, 1)
    const second = channel(PAYER_A, SELLER, 2)
    fund(first)
    fund(second)
    // Every write waits a macrotask, so both checks finish before either commit writes.
    const put = s.storage.put
    s.storage.put = (async (key: string, value: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return put(key, value)
    }) as typeof put
    const results = await Promise.all([
      s.settle(payment(first, PENNY, PENNY), requirements(PENNY)),
      s.settle(payment(second, PENNY, PENNY), requirements(PENNY)),
    ])
    expect(results.filter((r) => r.success)).toHaveLength(1)
    const refused = results.filter((r) => !r.success)
    expect(refused.map((r) => r.errorReason)).toEqual([REASONS.unsettledCap])
    expect(refused[0]?.errorReason).toMatch(/payer_unsettled_cap$/)
    // The check's own refusal asks for a claim now; the commit's does not, so this one came from the commit.
    expect(wakes.every((at) => at > clock)).toBe(true)
    expect((await s.unsettled(SELLER)).channels.map((c) => c.unsettled)).toEqual([PENNY.toString()])
  })

  it('still commits the charge when asking for the next run fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const s = scheme({}, memoryStorage(), {
      wake: async () => {
        throw new Error('alarm unavailable')
      },
    })
    const ch = channel(PAYER_A)
    fund(ch)
    const settled = await pay(s, ch, 0n)
    expect(settled.success).toBe(true)
    expect(stored(s, ch)?.chargedCumulativeAmount).toBe(PENNY.toString())
    expect((await s.unsettled(SELLER)).channels).toHaveLength(1)
    expect(errors.mock.calls.some(([tag]) => tag === 'batch-schedule failed')).toBe(true)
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
    // The sweep queued before the claim finds nothing claimed, and is dropped.
    expect(sweepCalls()).toHaveLength(1)
    expect(s.storage.map.get('bs:sweep')).toEqual([])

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

  it('does not split a batch whose claim was sent without a receipt, and reads it back at the retry instead of sending it again', async () => {
    const s = scheme({ claimAt: PENNY })
    const a = channel(PAYER_A)
    const b = channel(PAYER_B)
    fund(a)
    fund(b)
    await pay(s, a, 0n)
    await pay(s, b, 0n)
    pendingClaim()
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls().map((c) => c.length)).toEqual([2])
    // Nothing is claimed yet, so the sweep queued before the claim finds nothing.
    expect(sweepCalls()).toHaveLength(1)
    expect(paidRows(s)).toEqual([])
    for (const ch of [a, b]) {
      expect(stored(s, ch)?.lastClaimError).toMatchObject({
        reason: 'settlement_pending',
        transaction: '0xabc',
        attempts: 1,
      })
    }

    // The claim was mined after all.
    for (const ch of [a, b]) (chain.get(ch.id) as ChainChannel).totalClaimed = PENNY
    clock += CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
    expect((await s.unsettled(SELLER)).channels).toEqual([])
    for (const ch of [a, b]) {
      expect(stored(s, ch)).toMatchObject({ totalClaimed: PENNY.toString(), charges: [] })
      expect(stored(s, ch)?.lastClaimError).toBeUndefined()
    }
    expect(sweepCalls()).toHaveLength(2)
    expect(sweepCalls().at(-1)).toEqual({ type: 'settle', receiver: SELLER, token: TOKEN.address })
    // A claim read back from the chain is recorded with the hash of the claim sent for it.
    expect(paidRows(s).map((r) => [r.transaction, r.readBack, r.channels.length])).toEqual([
      ['0xabc', true, 1],
      ['0xabc', true, 1],
    ])
  })

  it('keeps rows for the whole claimed total when a pending claim mines and the payer pays again before the retry', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    pendingClaim()
    await s.claimDue(serialize, NETWORK)
    // The claim was mined after all, and the payer pays again before the retry.
    ;(chain.get(ch.id) as ChainChannel).totalClaimed = PENNY
    clock += 1_000
    expect((await pay(s, ch, PENNY)).success).toBe(true)
    expect(stored(s, ch)).toMatchObject({
      totalClaimed: PENNY.toString(),
      charges: [{ cumulative: (2n * PENNY).toString() }],
    })
    expect(stored(s, ch)?.lastClaimError).toBeUndefined()
    clock += CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    expect(chain.get(ch.id)?.totalClaimed).toBe(2n * PENNY)
    const rows = paidRows(s)
    expect(rows.map((r) => [r.transaction, r.readBack])).toEqual([
      ['0xabc', true],
      ['0xc1a1', undefined],
    ])
    const sum = rows
      .flatMap((r) => r.channels as Array<{ from: string; to: string }>)
      .reduce((total, c) => total + BigInt(c.to) - BigInt(c.from), 0n)
    expect(sum).toBe(2n * PENNY)
  })

  it('alerts once a claim has gone unconfirmed three times in a row, and at once while the payer is withdrawing', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    for (const wait of [0, CLAIM_RETRY_MS, 2 * CLAIM_RETRY_MS]) {
      clock += wait
      pendingClaim()
      await s.claimDue(serialize, NETWORK)
    }
    expect(claimCalls()).toHaveLength(3)
    expect(stored(s, ch)?.lastClaimError).toMatchObject({ attempts: 3, transaction: '0xabc' })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('failed 3 times')
    expect(alerts[0]).toContain('settlement_pending')

    const other = channel(PAYER_B)
    fund(other)
    await pay(s, other, 0n)
    ;(chain.get(other.id) as ChainChannel).withdrawRequestedAt = 123
    await s.verify(payment(other, 2n * PENNY, PENNY), requirements(PENNY))
    alerts = []
    // The first channel waits out its retry, so this claim is the withdrawing channel's alone.
    pendingClaim()
    await s.claimDue(serialize, NETWORK)
    expect(alerts).toEqual([expect.stringContaining('while the payer is withdrawing')])
  })

  it('reads a sweep sent without a receipt back as landed when the next sweep finds nothing to settle', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    const library = settleSpy.getMockImplementation() as BatchSettlementEvmScheme['settle']
    let held = true
    settleSpy.mockImplementation(async (payload, req) => {
      if ((payload.payload as { type: string }).type === 'settle' && held) {
        held = false
        // It mines after the facilitator stops waiting.
        unswept.delete(SELLER)
        return {
          success: false,
          errorReason: 'settlement_pending',
          transaction: '0x5e00',
          network: req.network,
        }
      }
      return library(payload, req)
    })
    await s.claimDue(serialize, NETWORK)
    expect(s.storage.map.get(`bs:sweeppending:${SELLER}`)).toBe('0x5e00')
    expect(s.storage.map.get('bs:sweep')).toEqual([SELLER])
    await s.claimDue(serialize, NETWORK)
    expect(sweepCalls()).toHaveLength(2)
    const swept = [...s.storage.map].filter(([key]) => key.startsWith(`bs:swept:${SELLER}:`))
    expect(swept.map(([, row]) => row)).toEqual([
      { at: clock, transaction: '0x5e00', readBack: true },
    ])
    expect(s.storage.map.has(`bs:sweeppending:${SELLER}`)).toBe(false)
    expect(s.storage.map.get('bs:sweep')).toEqual([])
  })

  it('stops the run on a full settlement queue at the sweep without counting it as a failed sweep', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    let calls = 0
    // The claim gets through the queue; the sweep finds it full.
    const full = <T>(run: () => Promise<T>): Promise<T> =>
      ++calls === 1 ? run() : Promise.reject(busy())
    await expect(s.claimDue(full, NETWORK)).rejects.toMatchObject({ name: 'Busy' })
    expect(claimCalls()).toHaveLength(1)
    expect(s.storage.map.has(`bs:sweepfail:${SELLER}`)).toBe(false)
    expect(s.storage.map.get('bs:sweep')).toEqual([SELLER])
  })

  it('takes the next payment after the seller claims above the ledger on chain itself, once', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    // The seller claims a voucher on chain that the facilitator verified but never charged.
    ;(chain.get(ch.id) as ChainChannel).totalClaimed = 3n * PENNY
    const pmt = payment(ch, 4n * PENNY, PENNY)
    const verified = await s.verify(pmt, requirements(PENNY))
    expect(verified).toMatchObject({
      isValid: true,
      extra: { chargedCumulativeAmount: (3n * PENNY).toString() },
    })
    const inner = { ...(pmt.payload as object), pendingId: verified.extra?.pendingId }
    const settled = await s.settle(
      { ...pmt, payload: inner } as PaymentPayload,
      requirements(PENNY),
    )
    expect(settled.success).toBe(true)
    expect(stored(s, ch)).toMatchObject({
      chargedCumulativeAmount: (4n * PENNY).toString(),
      totalClaimed: (3n * PENNY).toString(),
      charges: [{ cumulative: (4n * PENNY).toString() }],
    })
    expect(paidRows(s)).toEqual([
      {
        at: clock,
        transaction: '',
        readBack: true,
        channels: [{ channelId: ch.id, from: '0', to: (3n * PENNY).toString() }],
      },
    ])
    expect(await s.settle(pmt, requirements(PENNY))).toMatchObject({
      success: false,
      errorReason: REASONS.cumulativeMismatch,
    })
    expect(paidRows(s)).toHaveLength(1)
  })

  it('counts a failed claim of one channel as claimed when the chain shows it landed', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    settleSpy.mockImplementationOnce(async (_payload, req) => {
      ;(chain.get(ch.id) as ChainChannel).totalClaimed = PENNY
      return {
        success: false,
        errorReason: 'invalid_batch_settlement_evm_transaction_failed',
        transaction: '',
        network: req.network,
      }
    })
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(1)
    expect((await s.unsettled(SELLER)).channels).toEqual([])
    expect(stored(s, ch)).toMatchObject({ totalClaimed: PENNY.toString(), charges: [] })
    expect(stored(s, ch)?.lastClaimError).toBeUndefined()
    expect(sweepCalls()).toHaveLength(1)
  })

  it('keeps a row of what each claim and sweep paid the seller, so it outlives the logs', async () => {
    const s = scheme({ claimAt: 2n * PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    await pay(s, ch, PENNY)
    await s.claimDue(serialize, NETWORK)
    expect(paidRows(s)).toEqual([
      {
        at: clock,
        transaction: '0xc1a1',
        channels: [{ channelId: ch.id, from: '0', to: (2n * PENNY).toString() }],
      },
    ])
    const swept = [...s.storage.map].filter(([key]) => key.startsWith(`bs:swept:${SELLER}:`))
    expect(swept.map(([, row]) => row)).toEqual([
      { at: clock, transaction: '0x5e77', amount: (2n * PENNY).toString() },
    ])
  })

  it('stops the run on a full settlement queue without counting it as a failed claim', async () => {
    const s = scheme({ claimAt: PENNY })
    const a = channel(PAYER_A)
    const b = channel(PAYER_B)
    fund(a)
    fund(b)
    await pay(s, a, 0n)
    await pay(s, b, 0n)
    const full = <T>(_run: () => Promise<T>): Promise<T> => Promise.reject(busy())
    await expect(s.claimDue(full, NETWORK)).rejects.toMatchObject({ name: 'Busy' })
    for (const ch of [a, b]) expect(stored(s, ch)?.lastClaimError).toBeUndefined()
    expect(
      (await s.unsettled(SELLER)).channels.map((c) => [c.unsettled, c.lastClaimError]),
    ).toEqual([
      [PENNY.toString(), undefined],
      [PENNY.toString(), undefined],
    ])
  })

  it("claims and sweeps one seller when another seller's run fails", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const s = scheme({ claimAt: PENNY })
    const broken = channel(PAYER_A, SELLER)
    const fine = channel(PAYER_A, OTHER_SELLER)
    fund(broken)
    fund(fine)
    await pay(s, broken, 0n)
    await pay(s, fine, 0n)
    // The first seller's record cannot be read once.
    const get = s.storage.get
    let failed = false
    s.storage.get = (async (key: string) => {
      if (!failed && key === `bs:ch:${broken.id}`) {
        failed = true
        throw new Error('storage read failed')
      }
      return get(key)
    }) as typeof get
    await s.claimDue(serialize, NETWORK)
    expect(failed).toBe(true)
    expect(claimCalls().map((c) => c.map((x) => x.voucher.channel.receiver))).toEqual([
      [OTHER_SELLER],
    ])
    expect(sweepCalls()).toEqual([{ type: 'settle', receiver: OTHER_SELLER, token: TOKEN.address }])
    expect((await s.unsettled(OTHER_SELLER)).channels).toEqual([])
    expect((await s.unsettled(SELLER)).channels).toHaveLength(1)
    expect(errors.mock.calls.some(([tag]) => tag === 'batch-claim failed')).toBe(true)
  })

  it('alerts once, at the third failed claim of a channel in a row', async () => {
    const s = scheme({ claimAt: PENNY })
    const ch = channel(PAYER_A)
    fund(ch)
    await pay(s, ch, 0n)
    failClaims = () => true
    await s.claimDue(serialize, NETWORK)
    expect(alerts).toEqual([])
    clock += CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    expect(alerts).toEqual([])
    clock += 2 * CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(3)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain(ch.id)
    expect(alerts[0]).toContain('failed 3 times')
    clock += 3 * CLAIM_RETRY_MS
    await s.claimDue(serialize, NETWORK)
    expect(claimCalls()).toHaveLength(4)
    expect(alerts).toHaveLength(1)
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
      credentials: {
        check: async () => {
          throw new Error('no credential expected')
        },
      },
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

  it('refuses a payTo that is the claim authorizer, as for the gas key', async () => {
    const s = scheme()
    const ch = channel(PAYER_A)
    fund(ch)
    const req = requirements(PENNY, authorizer.address)
    const body = { paymentPayload: payment(ch, PENNY, PENNY), paymentRequirements: req }
    expect(await (await handle(post('/verify', body), deps(s))).json()).toEqual({
      isValid: false,
      invalidReason: 'invalid_pay_to',
    })
    expect(await (await handle(post('/settle', body), deps(s))).json()).toMatchObject({
      success: false,
      errorReason: 'invalid_pay_to',
    })
    expect(verifySpy).not.toHaveBeenCalled()
  })

  it('queues a self-managed deposit even when it is marked cancel', async () => {
    const s = scheme()
    const d = deps(s)
    const deposit = payment(channel(PAYER_A), PENNY, PENNY, {
      type: 'deposit',
      deposit: { amount: '500', authorization: {} },
      cancel: true,
    })
    const req = requirements(PENNY, SELLER, { voucherManager: 'server' })
    await handle(post('/settle', { paymentPayload: deposit, paymentRequirements: req }), d)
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
