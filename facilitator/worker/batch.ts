/**
 * x402's `batch-settlement` scheme with the facilitator keeping the vouchers
 * (the spec's facilitator-managed mode). A payer deposits tGBP into the
 * scheme's escrow contract once, then signs a cumulative voucher for each paid
 * request. The facilitator verifies each voucher at once, so the seller serves
 * at once, and records the charge. It claims a seller's vouchers from many
 * payers in one transaction when the seller's unsettled total reaches a set
 * value or its oldest unsettled charge reaches a set age, then sweeps the
 * claimed tGBP to the seller.
 *
 * Self-managed sellers, who keep their own vouchers and send `claim` and
 * `settle` themselves, go straight to the library scheme.
 */
import type { PendingSettlementStore } from '@x402/core/facilitator'
import type {
  FacilitatorContext,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types'
import type {
  AuthorizerSigner,
  BatchSettlementFacilitatorEvmSigner,
  BatchSettlementVoucherClaim,
  ChannelConfig,
} from '@x402/evm'
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/facilitator'
import { type Address, getAddress, type Hex, isAddress, parseUnits, slice } from 'viem'

import type { FacilitatorStorage } from './facilitator.js'

export const BATCH_SCHEME = 'batch-settlement'

/**
 * How long a payer must wait to take back unclaimed escrow (the contract's
 * timed withdrawal), in seconds. Every channel opened with this facilitator
 * commits to it. A seller's claim interval must be well inside it, so every
 * voucher is claimed before a withdrawal could finalize.
 */
export const WITHDRAW_DELAY_SECS = 86_400

/** A `/verify` reserves the channel for its `/settle` this long, so two requests cannot spend one watermark. */
export const RESERVATION_MS = 60_000

/** Most vouchers in one claim transaction; the library's default batch. */
export const MAX_CLAIMS_PER_TX = 100

/** Most unclaimed charges kept per channel; past it new payments are refused until a claim. */
export const MAX_CHARGES_PER_CHANNEL = 1_000

/** A failed claim is tried again after this long, times the attempts so far, up to an hour. */
export const CLAIM_RETRY_MS = 60_000

const R = 'invalid_batch_settlement_evm_'
/** The spec's error reasons this file returns. The library does not export them. */
export const REASONS = {
  voucherManager: `${R}voucher_manager_unsupported`,
  unexpectedPendingId: `${R}unexpected_pending_id`,
  unexpectedCancel: `${R}unexpected_cancel`,
  amountMismatch: `${R}accepted_amount_mismatch`,
  chargeAboveAccepted: `${R}charge_exceeds_accepted`,
  refundAuthorizer: `${R}refund_authorizer_mismatch`,
  withdrawalPending: `${R}withdrawal_pending`,
  cumulativeMismatch: `${R}cumulative_amount_mismatch`,
  channelBusy: `${R}channel_busy`,
  pendingIdMismatch: `${R}pending_id_mismatch`,
  unsettledCap: `${R}payer_unsettled_cap`,
} as const

/** When a seller's vouchers are claimed, and how much one payer may owe it unclaimed. */
export interface SellerLimits {
  /** Claim once the seller's unclaimed total, across its payers, reaches this many base units. */
  claimAt: bigint
  /** Claim once the seller's oldest unclaimed charge is this many seconds old. */
  claimAfterSecs: number
  /** Refuse a payer's next payment if it would take what the payer owes this seller unclaimed past this. */
  maxUnsettledPerPayer: bigint
}

/** The limits a seller gets unless `BATCH_SETTLEMENT_LIMITS` says otherwise: £1, one hour, £5. */
export function defaultLimits(decimals: number): SellerLimits {
  return {
    claimAt: parseUnits('1', decimals),
    claimAfterSecs: 3_600,
    maxUnsettledPerPayer: parseUnits('5', decimals),
  }
}

/** Thrown for a bad `BATCH_SETTLEMENT_LIMITS`; the Worker answers 503 rather than run on a typo. */
export class BadLimits extends Error {
  constructor(message: string) {
    super(`BATCH_SETTLEMENT_LIMITS: ${message}`)
    this.name = 'BadLimits'
  }
}

/**
 * Reads `BATCH_SETTLEMENT_LIMITS`, a JSON object keyed by seller `payTo`
 * address, plus an optional `default` entry that every seller starts from:
 *
 * `{"default": {"claimAtGbp": "1", "claimAfterSecs": 3600, "maxUnsettledPerPayerGbp": "5"},
 *   "0xSeller…": {"claimAtGbp": "0.25"}}`
 *
 * Amounts are pounds as decimal strings. Returns each seller's limits.
 */
export function parseLimits(
  raw: string | undefined,
  decimals: number,
): (payTo: string) => SellerLimits {
  const base = defaultLimits(decimals)
  if (raw === undefined || raw.trim() === '') return () => base
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new BadLimits('not JSON')
  }
  if (!isRecord(parsed)) throw new BadLimits('must be a JSON object')
  const start =
    parsed.default === undefined ? base : merge(base, parsed.default, 'default', decimals)
  const sellers = new Map<string, SellerLimits>()
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'default') continue
    if (!isAddress(key)) throw new BadLimits(`${key} is not an address`)
    sellers.set(getAddress(key), merge(start, value, key, decimals))
  }
  return (payTo) => (isAddress(payTo) ? sellers.get(getAddress(payTo)) : undefined) ?? start
}

function merge(base: SellerLimits, entry: unknown, name: string, decimals: number): SellerLimits {
  if (!isRecord(entry)) throw new BadLimits(`${name} must be an object`)
  const known = ['claimAtGbp', 'claimAfterSecs', 'maxUnsettledPerPayerGbp']
  for (const key of Object.keys(entry)) {
    if (!known.includes(key)) throw new BadLimits(`${name}.${key} is not a known limit`)
  }
  const pounds = (key: string, fallback: bigint): bigint => {
    const value = entry[key]
    if (value === undefined) return fallback
    if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)) {
      throw new BadLimits(`${name}.${key} must be a pound amount as a string, like "1.50"`)
    }
    const units = parseUnits(value, decimals)
    if (units === 0n) throw new BadLimits(`${name}.${key} must be above zero`)
    return units
  }
  const secs = entry.claimAfterSecs ?? base.claimAfterSecs
  // Half the withdrawal delay leaves the other half for the alarm, a retry and the receipt.
  if (
    !Number.isInteger(secs) ||
    (secs as number) < 60 ||
    (secs as number) > WITHDRAW_DELAY_SECS / 2
  ) {
    throw new BadLimits(
      `${name}.claimAfterSecs must be a whole number from 60 to ${WITHDRAW_DELAY_SECS / 2}`,
    )
  }
  return {
    claimAt: pounds('claimAtGbp', base.claimAt),
    claimAfterSecs: secs as number,
    maxUnsettledPerPayer: pounds('maxUnsettledPerPayerGbp', base.maxUnsettledPerPayer),
  }
}

/** One paid request the seller has served and not yet been paid for on chain. */
export interface Charge {
  /** When it was committed, in ms. */
  at: number
  /** Its price in base units. */
  amount: string
  /** The channel's charged total after it, so a claim to that total covers it. */
  cumulative: string
}

/** What the facilitator keeps per channel. Amounts are base-unit strings. */
export interface ChannelRecord {
  channelId: Hex
  config: ChannelConfig
  /** What the seller has charged on this channel in total: the watermark. */
  chargedCumulativeAmount: string
  /** The ceiling the payer's latest voucher signs for, and its signature. */
  signedMaxClaimable: string
  signature: Hex
  /** Mirrored from chain at the last verify or claim. */
  balance: string
  totalClaimed: string
  withdrawRequestedAt: number
  refundNonce: string
  /** Charges above `totalClaimed`, oldest first: the payments not yet settled. */
  charges: Charge[]
  /** Claim at the next run: a payment hit the cap, or the payer started a withdrawal. */
  claimNow?: boolean
  /** The last claim that failed; cleared when one succeeds. */
  lastClaimError?: { at: number; reason: string; attempts: number }
}

export interface ManagedOptions {
  /** Signs claim batches as every managed channel's `receiverAuthorizer`. It holds nothing. */
  authorizer: AuthorizerSigner
  storage: FacilitatorStorage
  /** The tGBP contract the facilitator takes. */
  token: Address
  limits: (payTo: string) => SellerLimits
  /** Asks to run `claimDue` at this time (ms), unless a run is already due sooner. */
  wake: (at: number) => Promise<void>
  now?: () => number
}

type ManagedPayload = {
  type: 'deposit' | 'voucher' | 'refund'
  channelConfig: ChannelConfig
  voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex }
  pendingId?: unknown
  cancel?: unknown
}

type Snapshot = {
  channelId: Hex
  balance: string
  totalClaimed: string
  withdrawRequestedAt: number
  refundNonce: string
}

/** The result of the checks every managed verify and settle runs. */
type Inspected =
  | { ok: false; response: VerifyResponse }
  | { ok: true; payer: string | undefined; snapshot: Snapshot; charged: bigint }

/**
 * The library's `batch-settlement` facilitator scheme, plus the
 * facilitator-managed voucher store when `managed` is given. Without it, the
 * facilitator advertises no `receiverAuthorizer` and serves self-managed
 * sellers only.
 */
export class TgbpBatchSettlementScheme extends BatchSettlementEvmScheme {
  private readonly managed?: ManagedOptions
  private readonly now: () => number
  private readonly reservations = new Map<
    Hex,
    { pendingId: string; voucher: string; until: number }
  >()
  private mutating: Promise<unknown> = Promise.resolve()

  constructor(
    signer: BatchSettlementFacilitatorEvmSigner,
    pendingSettlementStore: PendingSettlementStore,
    managed?: ManagedOptions,
  ) {
    // No delegatedRefund: one bearer token cannot tell which seller opened a channel,
    // so a refund needs the seller's own refundAuthorizer signature.
    super(signer, managed?.authorizer, { pendingSettlementStore })
    this.managed = managed
    this.now = managed?.now ?? Date.now
  }

  override getExtra(network: string) {
    const extra = super.getExtra(network)
    if (!extra) return undefined
    return {
      ...extra,
      voucherManager: ['server', 'facilitator'],
      withdrawDelay: WITHDRAW_DELAY_SECS,
    }
  }

  override async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
    extensions?: Record<string, unknown>,
  ): Promise<VerifyResponse> {
    if (!isManaged(requirements)) return super.verify(payload, requirements, context, extensions)
    if (!this.managed) return { isValid: false, invalidReason: REASONS.voucherManager }
    const p = payload.payload as unknown as ManagedPayload
    if (p.pendingId !== undefined)
      return { isValid: false, invalidReason: REASONS.unexpectedPendingId }
    if (p.cancel !== undefined) return { isValid: false, invalidReason: REASONS.unexpectedCancel }
    if (!isUint(requirements.amount) || payload.accepted?.amount !== requirements.amount) {
      return { isValid: false, invalidReason: REASONS.amountMismatch }
    }
    const priced = p.type === 'refund' ? 0n : BigInt(requirements.amount)
    const checked = await this.inspect(payload, requirements, context, priced)
    if (!checked.ok) return checked.response
    const { channelId } = checked.snapshot
    const held = this.reservation(channelId)
    if (held) return { isValid: false, invalidReason: REASONS.channelBusy, payer: checked.payer }
    const pendingId = randomId()
    this.reservations.set(channelId, {
      pendingId,
      voucher: voucherKey(p),
      until: this.now() + RESERVATION_MS,
    })
    return {
      isValid: true,
      payer: checked.payer,
      extra: {
        ...checked.snapshot,
        chargedCumulativeAmount: checked.charged.toString(),
        pendingId,
      },
    }
  }

  override async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const p = payload.payload as unknown as ManagedPayload
    if (!isManaged(requirements) || !['deposit', 'voucher', 'refund'].includes(p.type)) {
      return super.settle(payload, requirements, context)
    }
    const fail = (errorReason: string, extra?: Record<string, unknown>): SettleResponse => ({
      success: false,
      errorReason,
      transaction: '',
      network: requirements.network,
      ...(extra ? { extra } : {}),
    })
    if (!this.managed) return fail(REASONS.voucherManager)

    const channelId = p.voucher?.channelId
    const held = channelId ? this.reservation(channelId) : undefined
    if (held && (held.pendingId !== p.pendingId || held.voucher !== voucherKey(p))) {
      return fail(REASONS.pendingIdMismatch)
    }
    if (p.cancel === true) {
      if (held) this.reservations.delete(channelId)
      return { success: true, transaction: '', network: requirements.network, amount: '' }
    }

    // A settle always checks again, with the price the payer signed for, so a lapsed
    // reservation, a restart or a missing pendingId cannot skip a check.
    if (p.type !== 'refund' && !(isUint(requirements.amount) && isUint(payload.accepted?.amount))) {
      return fail(REASONS.amountMismatch)
    }
    const accepted = p.type === 'refund' ? 0n : BigInt(payload.accepted?.amount as string)
    const actual = p.type === 'refund' ? 0n : BigInt(requirements.amount)
    if (actual > accepted) return fail(REASONS.chargeAboveAccepted)
    const checked = await this.inspect(
      payload,
      { ...requirements, amount: accepted.toString() },
      context,
      accepted,
    )
    if (!checked.ok) {
      const { invalidReason, extra } = checked.response
      return fail(invalidReason ?? 'invalid_payload', extra)
    }
    const id = checked.snapshot.channelId
    // Hold the channel through the chain write, so no voucher commits against escrow it moves.
    const token = randomId()
    this.reservations.set(id, { pendingId: token, voucher: voucherKey(p), until: Infinity })
    try {
      if (p.type === 'voucher') return await this.commitVoucher(p, checked, actual, requirements)
      if (p.type === 'deposit') {
        const result = await super.settle(payload, requirements, context)
        if (!result.success) return result
        return await this.commitDeposit(p, checked, actual, result)
      }
      const result = await super.settle(payload, requirements, context)
      if (!result.success) return result
      return await this.commitRefund(checked, result)
    } finally {
      if (this.reservations.get(id)?.pendingId === token) this.reservations.delete(id)
    }
  }

  /**
   * Claims every seller whose limits are reached, then sweeps claimed tGBP to
   * the sellers. Runs chain writes through `serialize`. Returns when it should
   * run next, or undefined when nothing is waiting.
   */
  async claimDue(
    serialize: <T>(run: () => Promise<T>) => Promise<T>,
    network: PaymentRequirements['network'],
  ): Promise<number | undefined> {
    const m = this.mustManage()
    const now = this.now()
    for (const receiver of (await this.list('bs:receivers')) as Address[]) {
      const records = await this.pending(receiver)
      // Zero-price charges owe nothing on chain: there is no claim row to send for them.
      const owing = records.filter(
        (r) => BigInt(r.chargedCumulativeAmount) > BigInt(r.totalClaimed),
      )
      for (const r of records) if (!owing.includes(r)) await this.clear(receiver, r.channelId)
      // A channel waiting out a failed claim neither triggers nor joins a claim until its retry.
      const ready = owing.filter((r) => retryAt(r) <= now)
      if (ready.length > 0 && this.due(receiver, ready, now)) {
        for (let i = 0; i < ready.length; i += MAX_CLAIMS_PER_TX) {
          await this.claim(receiver, ready.slice(i, i + MAX_CLAIMS_PER_TX), serialize, network)
        }
      }
    }
    for (const receiver of await this.list('bs:sweep')) {
      await this.sweep(receiver as Address, m.token, serialize, network)
    }
    return this.nextRun()
  }

  /** The seller's channels with unclaimed charges, for the seller to see what it is owed. */
  async unsettled(payTo: string): Promise<{
    payTo: string
    limits: { claimAt: string; claimAfterSecs: number; maxUnsettledPerPayer: string }
    channels: Array<{
      channelId: Hex
      payer: string
      chargedCumulativeAmount: string
      totalClaimed: string
      unsettled: string
      charges: Charge[]
      lastClaimError?: ChannelRecord['lastClaimError']
    }>
  }> {
    const m = this.mustManage()
    const receiver = getAddress(payTo)
    const limits = m.limits(receiver)
    const records = await this.pending(receiver)
    return {
      payTo: receiver,
      limits: {
        claimAt: limits.claimAt.toString(),
        claimAfterSecs: limits.claimAfterSecs,
        maxUnsettledPerPayer: limits.maxUnsettledPerPayer.toString(),
      },
      channels: records.map((r) => ({
        channelId: r.channelId,
        payer: r.config.payer,
        chargedCumulativeAmount: r.chargedCumulativeAmount,
        totalClaimed: r.totalClaimed,
        unsettled: (BigInt(r.chargedCumulativeAmount) - BigInt(r.totalClaimed)).toString(),
        charges: r.charges,
        ...(r.lastClaimError ? { lastClaimError: r.lastClaimError } : {}),
      })),
    }
  }

  /** The managed checks shared by verify and settle: spec rules 12–14 and the payer cap on top of the library's. */
  private async inspect(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | undefined,
    priced: bigint,
  ): Promise<Inspected> {
    const m = this.mustManage()
    const p = payload.payload as unknown as ManagedPayload
    const refusal = (invalidReason: string, payer?: string, extra?: Record<string, unknown>) => ({
      ok: false as const,
      response: { isValid: false, invalidReason, payer, ...(extra ? { extra } : {}) },
    })
    // Rule 13. Without delegatedRefund, the seller's refund key is the only refund consent.
    const refundAuthorizer = requirements.extra?.refundAuthorizer
    const salt = p.channelConfig?.salt
    if (
      typeof refundAuthorizer !== 'string' ||
      !isAddress(refundAuthorizer) ||
      typeof salt !== 'string' ||
      !/^0x[0-9a-fA-F]{64}$/.test(salt) ||
      getAddress(slice(salt as Hex, 12)) !== getAddress(refundAuthorizer)
    ) {
      return refusal(REASONS.refundAuthorizer)
    }

    const verified = await super.verify(payload, requirements, context)
    if (!verified.isValid) return { ok: false, response: verified }
    const snapshot = verified.extra as unknown as Snapshot
    const payer = verified.payer
    const record = await this.load(snapshot.channelId)

    // Rule 14: a pending withdrawal could take escrow a new charge counts on. Claim what is owed now.
    if (snapshot.withdrawRequestedAt !== 0) {
      if (p.type !== 'refund') {
        if (record) await this.flagClaim(record, snapshot)
        return refusal(REASONS.withdrawalPending, payer, { ...snapshot })
      }
    }

    // Rule 12, the watermark: the voucher must sign for exactly the charged total plus this price.
    const charged = record ? BigInt(record.chargedCumulativeAmount) : BigInt(snapshot.totalClaimed)
    if (BigInt(p.voucher.maxClaimableAmount) !== charged + priced) {
      return refusal(REASONS.cumulativeMismatch, payer, {
        channelState: { ...snapshot, chargedCumulativeAmount: charged.toString() },
        voucherState: record
          ? { signedMaxClaimable: record.signedMaxClaimable, signature: record.signature }
          : {},
      })
    }

    if (p.type !== 'refund') {
      const receiver = getAddress(p.channelConfig.receiver)
      const limits = m.limits(receiver)
      const owed = await this.owedBy(
        receiver,
        getAddress(p.channelConfig.payer),
        snapshot.channelId,
      )
      const thisChannel = charged - BigInt(snapshot.totalClaimed)
      const full = (record?.charges.length ?? 0) >= MAX_CHARGES_PER_CHANNEL
      if (full || owed + thisChannel + priced > limits.maxUnsettledPerPayer) {
        // Claim now, so the payer can pay again once the batch settles.
        await this.flagPayer(receiver, getAddress(p.channelConfig.payer))
        return refusal(REASONS.unsettledCap, payer)
      }
    }
    return { ok: true, payer, snapshot, charged }
  }

  private async commitVoucher(
    p: ManagedPayload,
    checked: Extract<Inspected, { ok: true }>,
    actual: bigint,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const record = await this.commit(p, checked, actual, checked.snapshot)
    if ('errorReason' in record) return { ...record, network: requirements.network }
    return {
      success: true,
      transaction: '',
      network: requirements.network,
      payer: checked.payer,
      amount: '',
      extra: chargeExtra(record, actual),
    }
  }

  private async commitDeposit(
    p: ManagedPayload,
    checked: Extract<Inspected, { ok: true }>,
    actual: bigint,
    result: SettleResponse,
  ): Promise<SettleResponse> {
    const after = (result.extra?.channelState ?? {}) as Partial<Snapshot>
    const snapshot = { ...checked.snapshot, ...definedOnly(after) }
    const record = await this.commit(p, checked, actual, snapshot)
    // The deposit landed but the charge did not: the escrow is the payer's, nothing is owed.
    if ('errorReason' in record) return { ...result, ...record, transaction: result.transaction }
    return { ...result, extra: chargeExtra(record, actual) }
  }

  private async commitRefund(
    checked: Extract<Inspected, { ok: true }>,
    result: SettleResponse,
  ): Promise<SettleResponse> {
    const after = (result.extra?.channelState ?? {}) as Partial<Snapshot>
    const record = await this.mutate(async () => {
      const r = await this.load(checked.snapshot.channelId)
      if (!r) return undefined
      // The refund's transaction claims the vouchers first, so every charge is now paid.
      const claimed = BigInt(after.totalClaimed ?? r.chargedCumulativeAmount)
      Object.assign(r, definedOnly(after), { totalClaimed: claimed.toString() })
      r.charges = r.charges.filter((c) => BigInt(c.cumulative) > claimed)
      r.claimNow = undefined
      r.lastClaimError = undefined
      await this.save(r)
      if (r.charges.length === 0) await this.unindex(getAddress(r.config.receiver), r.channelId)
      return r
    })
    const charged = record?.chargedCumulativeAmount ?? checked.charged.toString()
    return {
      ...result,
      extra: {
        ...result.extra,
        chargeCount: record?.charges.length ?? 0,
        channelState: {
          ...checked.snapshot,
          ...definedOnly(after),
          chargedCumulativeAmount: charged,
        },
      },
    }
  }

  /** Commits a charge if the watermark has not moved since the check. */
  private commit(
    p: ManagedPayload,
    checked: Extract<Inspected, { ok: true }>,
    actual: bigint,
    snapshot: Snapshot,
  ): Promise<ChannelRecord | { success: false; errorReason: string; transaction: string }> {
    return this.mutate(async () => {
      const existing = await this.load(snapshot.channelId)
      const charged = existing
        ? BigInt(existing.chargedCumulativeAmount)
        : BigInt(snapshot.totalClaimed)
      if (charged !== checked.charged) {
        // A repeated settle lands here: the charge was committed once and is not committed again.
        return { success: false as const, errorReason: REASONS.cumulativeMismatch, transaction: '' }
      }
      const next = charged + actual
      const at = this.now()
      const record: ChannelRecord = {
        channelId: snapshot.channelId,
        config: p.channelConfig,
        chargedCumulativeAmount: next.toString(),
        signedMaxClaimable: p.voucher.maxClaimableAmount,
        signature: p.voucher.signature,
        balance: snapshot.balance,
        totalClaimed: snapshot.totalClaimed,
        withdrawRequestedAt: snapshot.withdrawRequestedAt,
        refundNonce: snapshot.refundNonce,
        charges: [
          ...(existing?.charges ?? []),
          { at, amount: actual.toString(), cumulative: next.toString() },
        ],
        ...(existing?.lastClaimError ? { lastClaimError: existing.lastClaimError } : {}),
      }
      await this.save(record)
      await this.index(record)
      return record
    }).then(async (record) => {
      if ('channelId' in record) await this.schedule(getAddress(record.config.receiver))
      return record
    })
  }

  /** Asks for a run when the seller's limits will next be reached. */
  private async schedule(receiver: Address): Promise<void> {
    const m = this.mustManage()
    const records = await this.pending(receiver)
    if (records.length === 0) return
    const now = this.now()
    await m.wake(this.due(receiver, records, now) ? now : this.dueAt(receiver, records))
  }

  private due(receiver: Address, records: ChannelRecord[], now: number): boolean {
    const limits = this.mustManage().limits(receiver)
    const total = records.reduce(
      (sum, r) => sum + BigInt(r.chargedCumulativeAmount) - BigInt(r.totalClaimed),
      0n,
    )
    return (
      total >= limits.claimAt ||
      this.dueAt(receiver, records) <= now ||
      records.some((r) => r.claimNow || r.withdrawRequestedAt !== 0)
    )
  }

  /** When the seller's oldest unclaimed charge reaches its age limit. */
  private dueAt(receiver: Address, records: ChannelRecord[]): number {
    const { claimAfterSecs } = this.mustManage().limits(receiver)
    const oldest = Math.min(...records.map((r) => r.charges[0]?.at ?? Infinity))
    return oldest + claimAfterSecs * 1000
  }

  private async nextRun(): Promise<number | undefined> {
    let next = Infinity
    const now = this.now()
    for (const receiver of (await this.list('bs:receivers')) as Address[]) {
      const records = await this.pending(receiver)
      const ready = records.filter((r) => retryAt(r) <= now)
      if (ready.length > 0) {
        next = Math.min(next, this.due(receiver, ready, now) ? now : this.dueAt(receiver, ready))
      }
      for (const r of records) if (retryAt(r) > now) next = Math.min(next, retryAt(r))
    }
    if ((await this.list('bs:sweep')).length > 0) next = Math.min(next, now + CLAIM_RETRY_MS)
    return next === Infinity ? undefined : Math.max(next, now)
  }

  /**
   * One `claimWithSignature` for these channels, signed by the authorizer. A
   * failed batch is split in halves until the channel that cannot be claimed
   * is found, so one bad channel does not hold up the seller's others.
   */
  private async claim(
    receiver: Address,
    records: ChannelRecord[],
    serialize: <T>(run: () => Promise<T>) => Promise<T>,
    network: PaymentRequirements['network'],
  ): Promise<void> {
    const m = this.mustManage()
    const targets = records.map((r) => ({ id: r.channelId, to: BigInt(r.chargedCumulativeAmount) }))
    const claims: BatchSettlementVoucherClaim[] = records.map((r) => ({
      voucher: { channel: r.config, maxClaimableAmount: r.signedMaxClaimable },
      signature: r.signature,
      totalClaimed: r.chargedCumulativeAmount,
    }))
    const requirements = settlementRequirements(network, m.token, receiver)
    let result: SettleResponse
    try {
      result = await serialize(() =>
        super.settle(
          { x402Version: 2, accepted: requirements, payload: { type: 'claim', claims } } as never,
          requirements,
        ),
      )
    } catch (error) {
      result = { success: false, errorReason: errorName(error), transaction: '', network }
    }
    const amount = targets.reduce(
      (sum, t, i) => sum + t.to - BigInt(records[i]?.totalClaimed ?? 0),
      0n,
    )
    console.log(
      'batch-claim',
      JSON.stringify({
        success: result.success,
        network,
        payTo: receiver,
        channels: targets.map((t) => t.id),
        amount: amount.toString(),
        transaction: result.transaction,
        errorReason: result.errorReason,
      }),
    )
    if (!result.success) {
      if (records.length > 1) {
        const half = Math.ceil(records.length / 2)
        await this.claim(receiver, records.slice(0, half), serialize, network)
        await this.claim(receiver, records.slice(half), serialize, network)
        return
      }
      await this.mutate(async () => {
        const r = await this.load(targets[0]?.id as Hex)
        if (!r) return
        r.lastClaimError = {
          at: this.now(),
          reason: result.errorReason ?? 'claim failed',
          attempts: (r.lastClaimError?.attempts ?? 0) + 1,
        }
        await this.save(r)
      })
      return
    }
    await this.mutate(async () => {
      for (const { id, to } of targets) {
        const r = await this.load(id)
        if (!r) continue
        const claimed = BigInt(r.totalClaimed) > to ? BigInt(r.totalClaimed) : to
        r.totalClaimed = claimed.toString()
        // Charges committed while the claim was in flight stay for the next one.
        r.charges = r.charges.filter((c) => BigInt(c.cumulative) > claimed)
        r.claimNow = undefined
        r.lastClaimError = undefined
        await this.save(r)
        if (r.charges.length === 0) await this.unindex(receiver, id)
      }
      await this.add('bs:sweep', receiver)
    })
  }

  /** Drops a channel that owes nothing from the seller's claim list. */
  private async clear(receiver: Address, channelId: Hex): Promise<void> {
    await this.mutate(async () => {
      const r = await this.load(channelId)
      if (!r || BigInt(r.chargedCumulativeAmount) > BigInt(r.totalClaimed)) return
      r.charges = []
      r.claimNow = undefined
      await this.save(r)
      await this.unindex(receiver, channelId)
    })
  }

  private async unindex(receiver: Address, channelId: Hex): Promise<void> {
    await this.remove(`bs:recv:${receiver}`, channelId)
    if ((await this.list(`bs:recv:${receiver}`)).length === 0)
      await this.remove('bs:receivers', receiver)
  }

  /** Moves the seller's claimed tGBP out of escrow to the seller, one transfer for every claim so far. */
  private async sweep(
    receiver: Address,
    token: Address,
    serialize: <T>(run: () => Promise<T>) => Promise<T>,
    network: PaymentRequirements['network'],
  ): Promise<void> {
    const requirements = settlementRequirements(network, token, receiver)
    let result: SettleResponse
    try {
      result = await serialize(() =>
        super.settle(
          {
            x402Version: 2,
            accepted: requirements,
            payload: { type: 'settle', receiver, token },
          } as never,
          requirements,
        ),
      )
    } catch (error) {
      result = { success: false, errorReason: errorName(error), transaction: '', network }
    }
    const nothing = !result.success && /nothing_to_settle/.test(result.errorReason ?? '')
    console.log(
      'batch-sweep',
      JSON.stringify({
        success: result.success,
        network,
        payTo: receiver,
        amount: result.amount,
        transaction: result.transaction,
        errorReason: result.errorReason,
      }),
    )
    if (result.success || nothing) {
      await this.mutate(() => this.remove('bs:sweep', receiver))
    }
  }

  private async flagClaim(record: ChannelRecord, snapshot: Snapshot): Promise<void> {
    await this.mutate(async () => {
      const r = await this.load(record.channelId)
      if (!r) return
      r.claimNow = true
      r.withdrawRequestedAt = snapshot.withdrawRequestedAt
      await this.save(r)
    })
    await this.mustManage().wake(this.now())
  }

  /** Asks for a claim of every channel on which the payer owes the seller. */
  private async flagPayer(receiver: Address, payer: Address): Promise<void> {
    await this.mutate(async () => {
      for (const r of await this.pending(receiver)) {
        if (getAddress(r.config.payer) !== payer) continue
        r.claimNow = true
        await this.save(r)
      }
    })
    await this.mustManage().wake(this.now())
  }

  /** What the payer owes the seller unclaimed on its other channels. */
  private async owedBy(receiver: Address, payer: Address, except: Hex): Promise<bigint> {
    let owed = 0n
    for (const r of await this.pending(receiver)) {
      if (r.channelId === except || getAddress(r.config.payer) !== payer) continue
      owed += BigInt(r.chargedCumulativeAmount) - BigInt(r.totalClaimed)
    }
    return owed
  }

  /** The seller's channels with charges above their claimed total; drops the rest from its index. */
  private async pending(receiver: string): Promise<ChannelRecord[]> {
    const out: ChannelRecord[] = []
    for (const id of await this.list(`bs:recv:${receiver}`)) {
      const r = await this.load(id as Hex)
      if (r && r.charges.length > 0) out.push(r)
    }
    return out
  }

  private async index(record: ChannelRecord): Promise<void> {
    const receiver = getAddress(record.config.receiver)
    await this.add(`bs:recv:${receiver}`, record.channelId)
    await this.add('bs:receivers', receiver)
  }

  private reservation(channelId: Hex) {
    const held = this.reservations.get(channelId)
    if (held && held.until <= this.now()) {
      this.reservations.delete(channelId)
      return undefined
    }
    return held
  }

  /** Runs record changes one at a time; a change awaits storage only, never the chain. */
  private mutate<T>(run: () => Promise<T>): Promise<T> {
    const next = this.mutating.then(run)
    this.mutating = next.catch(() => undefined)
    return next
  }

  private mustManage(): ManagedOptions {
    if (!this.managed) throw new Error('batch settlement is not managed here')
    return this.managed
  }

  private load(channelId: Hex): Promise<ChannelRecord | undefined> {
    return this.mustManage().storage.get<ChannelRecord>(`bs:ch:${channelId}`)
  }

  private save(record: ChannelRecord): Promise<void> {
    return this.mustManage().storage.put(`bs:ch:${record.channelId}`, record)
  }

  private async list(key: string): Promise<string[]> {
    return (await this.mustManage().storage.get<string[]>(key)) ?? []
  }

  private async add(key: string, value: string): Promise<void> {
    const list = await this.list(key)
    if (!list.includes(value)) await this.mustManage().storage.put(key, [...list, value])
  }

  private async remove(key: string, value: string): Promise<void> {
    const list = await this.list(key)
    if (list.includes(value)) {
      await this.mustManage().storage.put(
        key,
        list.filter((v) => v !== value),
      )
    }
  }
}

/** A base-10 amount with no sign or leading zeros: the spec's canonical amount string. */
function isUint(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)
}

function isManaged(requirements: PaymentRequirements): boolean {
  return requirements.extra?.voucherManager === 'facilitator'
}

function voucherKey(p: ManagedPayload): string {
  return `${p.voucher?.maxClaimableAmount}:${p.voucher?.signature}`
}

function retryAt(r: ChannelRecord): number {
  const e = r.lastClaimError
  if (!e) return 0
  return e.at + Math.min(CLAIM_RETRY_MS * e.attempts, 3_600_000)
}

function chargeExtra(record: ChannelRecord, actual: bigint): Record<string, unknown> {
  return {
    chargedAmount: actual.toString(),
    chargeCount: record.charges.length,
    channelState: {
      channelId: record.channelId,
      balance: record.balance,
      totalClaimed: record.totalClaimed,
      withdrawRequestedAt: record.withdrawRequestedAt,
      refundNonce: record.refundNonce,
      chargedCumulativeAmount: record.chargedCumulativeAmount,
    },
  }
}

function settlementRequirements(
  network: PaymentRequirements['network'],
  token: Address,
  receiver: Address,
): PaymentRequirements {
  return {
    scheme: BATCH_SCHEME,
    network,
    asset: token,
    amount: '0',
    payTo: receiver,
    maxTimeoutSeconds: 300,
    extra: {},
  }
}

function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

function errorName(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message.replace(/https?:\/\/\S+/g, '<url>')}`
    : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
