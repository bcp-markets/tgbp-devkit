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
import {
  type AuthorizerSigner,
  BATCH_SETTLEMENT_ADDRESS,
  type BatchSettlementFacilitatorEvmSigner,
  type BatchSettlementVoucherClaim,
  type ChannelConfig,
} from '@x402/evm'
import { batchSettlementABI, computeChannelId } from '@x402/evm/batch-settlement'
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

/** A channel's claim failing or going unconfirmed this many times in a row, or a sweep failing, raises an alert. */
export const CLAIM_ALERT_ATTEMPTS = 3

const R = 'invalid_batch_settlement_evm_'
/** The spec's error reasons this file returns. The library does not export them. */
export const REASONS = {
  voucherManager: `${R}voucher_manager_unsupported`,
  unexpectedPendingId: `${R}unexpected_pending_id`,
  unexpectedCancel: `${R}unexpected_cancel`,
  amountMismatch: `${R}accepted_amount_mismatch`,
  chargeAboveAccepted: `${R}charge_exceeds_accepted`,
  refundAuthorizer: `${R}refund_authorizer_mismatch`,
  withdrawDelay: `${R}withdraw_delay_mismatch`,
  withdrawalPending: `${R}withdrawal_pending`,
  cumulativeMismatch: `${R}cumulative_amount_mismatch`,
  channelBusy: `${R}channel_busy`,
  pendingIdMismatch: `${R}pending_id_mismatch`,
  unsettledCap: `${R}payer_unsettled_cap`,
  channelIdNotCanonical: `${R}channel_id_not_canonical`,
  managedRefund: `${R}managed_refund_unsupported`,
  receiverAuthorizer: `${R}receiver_authorizer_mismatch`,
  channelManaged: `${R}channel_is_facilitator_managed`,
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
    if (sellers.has(getAddress(key))) throw new BadLimits(`${key} is listed twice`)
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
  /** Mirrored from chain at the last commit; a claim moves `totalClaimed` up to what it claimed. */
  balance: string
  totalClaimed: string
  withdrawRequestedAt: number
  refundNonce: string
  /** Charges above `totalClaimed`, oldest first: the payments not yet settled. */
  charges: Charge[]
  /** Claim at the next run: a payment hit the cap, or the payer started a withdrawal. */
  claimNow?: boolean
  /**
   * The last claim that failed; cleared when one succeeds. `transaction` is a
   * claim that was sent but whose receipt never came; the next run reads it back.
   */
  lastClaimError?: {
    at: number
    reason: string
    attempts: number
    message?: string
    transaction?: string
  }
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
  /** Posts a failure someone must act on, such as a claim that keeps failing. */
  alert?: (text: string) => Promise<void>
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
  private readonly chain: BatchSettlementFacilitatorEvmSigner

  constructor(
    signer: BatchSettlementFacilitatorEvmSigner,
    pendingSettlementStore: PendingSettlementStore,
    managed?: ManagedOptions,
  ) {
    // No delegatedRefund: one bearer token cannot tell which seller opened a channel,
    // so a refund needs the seller's own refundAuthorizer signature.
    super(signer, managed?.authorizer, { pendingSettlementStore })
    this.chain = signer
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
    // A payload that is not an object is the library's to refuse.
    if (!isManaged(requirements) || !isRecord(payload.payload)) {
      if (this.managed && isRecord(payload.payload)) {
        const refused = await this.namesManaged(payload.payload, requirements.network)
        if (refused) return { isValid: false, invalidReason: refused }
      }
      return super.verify(payload, requirements, context, extensions)
    }
    if (!this.managed) return { isValid: false, invalidReason: REASONS.voucherManager }
    const p = payload.payload as unknown as ManagedPayload
    // The contract checks a refund against our key, so the facilitator must sign it
    // itself after checking the seller's consent. Until it does, a payer exits by the
    // timed withdrawal.
    if (p.type === 'refund') return { isValid: false, invalidReason: REASONS.managedRefund }
    // The library matches channel ids in any letter case, but records are keyed by the
    // string: one casing only, or one voucher could be charged once per casing.
    if (!isCanonicalId(p.voucher?.channelId)) {
      return { isValid: false, invalidReason: REASONS.channelIdNotCanonical }
    }
    if (p.pendingId !== undefined)
      return { isValid: false, invalidReason: REASONS.unexpectedPendingId }
    if (p.cancel !== undefined) return { isValid: false, invalidReason: REASONS.unexpectedCancel }
    if (!isUint(requirements.amount) || payload.accepted?.amount !== requirements.amount) {
      return { isValid: false, invalidReason: REASONS.amountMismatch }
    }
    const checked = await this.inspect(payload, requirements, context, BigInt(requirements.amount))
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
    const fail = (errorReason: string, extra?: Record<string, unknown>): SettleResponse => ({
      success: false,
      errorReason,
      transaction: '',
      network: requirements.network,
      ...(extra ? { extra } : {}),
    })
    if (
      !isManaged(requirements) ||
      !isRecord(payload.payload) ||
      !['deposit', 'voucher', 'refund'].includes(p.type)
    ) {
      if (this.managed && isRecord(payload.payload)) {
        const refused = await this.namesManaged(payload.payload, requirements.network)
        if (refused) return fail(refused)
      }
      return super.settle(payload, requirements, context)
    }
    if (!this.managed) return fail(REASONS.voucherManager)
    if (p.type === 'refund') return fail(REASONS.managedRefund)
    if (!isCanonicalId(p.voucher?.channelId)) return fail(REASONS.channelIdNotCanonical)

    const channelId = p.voucher.channelId
    const held = this.reservation(channelId)
    if (held && (held.pendingId !== p.pendingId || held.voucher !== voucherKey(p))) {
      return fail(REASONS.pendingIdMismatch)
    }
    if (p.cancel === true) {
      if (held) this.reservations.delete(channelId)
      return { success: true, transaction: '', network: requirements.network, amount: '' }
    }

    // A settle always checks again, with the price the payer signed for, so a lapsed
    // reservation, a restart or a missing pendingId cannot skip a check.
    if (!(isUint(requirements.amount) && isUint(payload.accepted?.amount))) {
      return fail(REASONS.amountMismatch)
    }
    const accepted = BigInt(payload.accepted?.amount as string)
    const actual = BigInt(requirements.amount)
    if (actual > accepted) return fail(REASONS.chargeAboveAccepted)
    // Hold the channel from here through the chain write, before any await, so no
    // other verify or settle runs against it and no voucher commits against escrow it moves.
    const token = randomId()
    this.reservations.set(channelId, {
      pendingId: token,
      voucher: voucherKey(p),
      until: Infinity,
    })
    try {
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
      if (p.type === 'voucher') return await this.commitVoucher(p, checked, actual, requirements)
      const result = await super.settle(payload, requirements, context)
      if (!result.success) return result
      // Money has moved on chain: a failure to record it must leave the transaction in the logs.
      try {
        return await this.commitDeposit(p, checked, actual, result)
      } catch (error) {
        await this.raise(
          `batch-settlement ${p.type} ${result.transaction} on ${checked.snapshot.channelId} ` +
            `landed on chain but was not recorded: ${errorName(error)}`,
        )
        throw error
      }
    } finally {
      if (this.reservations.get(channelId)?.pendingId === token) {
        this.reservations.delete(channelId)
      }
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
    // One seller's failure must not stop the others' claims and sweeps. A full
    // settlement queue stops the whole run, so the alarm retries it.
    const each = async (what: string, receiver: string, run: () => Promise<void>) => {
      try {
        await run()
      } catch (error) {
        if (isBusy(error)) throw error
        console.error(
          `batch-${what} failed`,
          JSON.stringify({ payTo: receiver, error: errorName(error) }),
        )
      }
    }
    for (const receiver of (await this.list('bs:receivers')) as Address[]) {
      await each('claim', receiver, async () => {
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
      })
    }
    for (const receiver of await this.list('bs:sweep')) {
      await each('sweep', receiver, () =>
        this.sweep(receiver as Address, m.token, serialize, network),
      )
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

  /**
   * Why a caller's claim or refund must be refused, or undefined to pass it to the
   * library. Each names its channels, whatever the requirements say: a claim in its
   * rows, a refund in its channel and the claims it carries. Our key must not sign
   * for a managed channel outside the ledger.
   */
  private async namesManaged(
    inner: Record<string, unknown>,
    network: PaymentRequirements['network'],
  ): Promise<string | undefined> {
    if (inner.type === 'claim') return this.claimsManaged(inner.claims, network)
    if (inner.type !== 'refund') return undefined
    const claims = Array.isArray(inner.claims) ? inner.claims : []
    return this.claimsManaged([{ voucher: { channel: inner.channelConfig } }, ...claims], network)
  }

  /**
   * Why a caller's claim rows must be refused, or undefined to pass them to the library.
   * A row whose channel id cannot be worked out is refused too: it is not proven unmanaged.
   */
  private async claimsManaged(
    claims: unknown,
    network: PaymentRequirements['network'],
  ): Promise<string | undefined> {
    // Not a list of rows: the library refuses the shape.
    if (!Array.isArray(claims)) return undefined
    for (const row of claims) {
      let channelId: Hex
      try {
        channelId = computeChannelId(row.voucher.channel, network)
      } catch {
        return 'invalid_payload'
      }
      if (await this.load(channelId)) return REASONS.channelManaged
    }
    return undefined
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
    // Rule 13. Without delegatedRefund, the seller's refund key is the only refund consent;
    // binding it now lets managed refunds be added later.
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
    // The claim interval is set inside this delay, so every channel must commit to it,
    // whether or not the seller passed it back in its requirements.
    if (p.channelConfig.withdrawDelay !== WITHDRAW_DELAY_SECS) return refusal(REASONS.withdrawDelay)
    // Only our key can sign the claim: a channel naming another authorizer, such as
    // one from before a key rotation, could never be claimed.
    const receiverAuthorizer = p.channelConfig.receiverAuthorizer
    if (
      typeof receiverAuthorizer !== 'string' ||
      !isAddress(receiverAuthorizer) ||
      getAddress(receiverAuthorizer) !== getAddress(m.authorizer.address)
    ) {
      return refusal(REASONS.receiverAuthorizer)
    }

    const verified = await super.verify(payload, requirements, context)
    if (!verified.isValid) return { ok: false, response: verified }
    const snapshot = verified.extra as unknown as Snapshot
    const payer = verified.payer
    const record = await this.load(snapshot.channelId)

    // Rule 14: a pending withdrawal could take escrow a new charge counts on. Claim what is owed now.
    if (snapshot.withdrawRequestedAt !== 0) {
      if (record) await this.flagClaim(record, snapshot)
      return refusal(REASONS.withdrawalPending, payer, { ...snapshot })
    }

    // Rule 12, the watermark: the voucher must sign for exactly the charged total plus this price.
    const charged = watermark(record, snapshot)
    if (BigInt(p.voucher.maxClaimableAmount) !== charged + priced) {
      return refusal(REASONS.cumulativeMismatch, payer, {
        channelState: { ...snapshot, chargedCumulativeAmount: charged.toString() },
        voucherState: record
          ? { signedMaxClaimable: record.signedMaxClaimable, signature: record.signature }
          : {},
      })
    }

    const receiver = getAddress(p.channelConfig.receiver)
    const limits = m.limits(receiver)
    const owed = await this.owedBy(receiver, getAddress(p.channelConfig.payer), snapshot.channelId)
    const thisChannel = charged - BigInt(snapshot.totalClaimed)
    const full = (record?.charges.length ?? 0) >= MAX_CHARGES_PER_CHANNEL
    if (full || owed + thisChannel + priced > limits.maxUnsettledPerPayer) {
      // Claim now, so the payer can pay again once the batch settles.
      await this.flagPayer(receiver, getAddress(p.channelConfig.payer))
      return refusal(REASONS.unsettledCap, payer)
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
    if (!result.extra?.channelState) {
      console.warn(
        'batch-deposit returned no channel state',
        JSON.stringify({ tx: result.transaction }),
      )
    }
    const after = (result.extra?.channelState ?? {}) as Partial<Snapshot>
    const snapshot = { ...checked.snapshot, ...definedOnly(after) }
    const record = await this.commit(p, checked, actual, snapshot)
    // The deposit landed but the charge did not: the escrow is the payer's, nothing is owed.
    if ('errorReason' in record) {
      console.error(
        'batch-deposit landed without its charge',
        JSON.stringify({
          tx: result.transaction,
          channelId: checked.snapshot.channelId,
          reason: record.errorReason,
        }),
      )
      return { ...result, ...record, transaction: result.transaction }
    }
    return { ...result, extra: chargeExtra(record, actual) }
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
      const charged = watermark(existing, snapshot)
      if (charged !== checked.charged) {
        // A repeated settle lands here: the charge was committed once and is not committed again.
        return { success: false as const, errorReason: REASONS.cumulativeMismatch, transaction: '' }
      }
      // A claim may have landed since the check read the chain: never move the claimed total back.
      const claimedBefore = existing ? BigInt(existing.totalClaimed) : 0n
      const onChain = BigInt(snapshot.totalClaimed)
      const claimed = claimedBefore > onChain ? claimedBefore : onChain
      const next = charged + actual
      // The payer cap again, under the lock: two payments on two channels could both pass the check.
      const receiver = getAddress(p.channelConfig.receiver)
      const payer = getAddress(p.channelConfig.payer)
      const owed = await this.owedBy(receiver, payer, snapshot.channelId)
      if (
        actual > 0n &&
        owed + next - claimed > this.mustManage().limits(receiver).maxUnsettledPerPayer
      ) {
        return { success: false as const, errorReason: REASONS.unsettledCap, transaction: '' }
      }
      let charges = existing?.charges ?? []
      let lastClaimError = existing?.lastClaimError
      if (existing && onChain > claimedBefore) {
        // A claim landed that this facilitator did not record: a pending claim mined, or
        // the seller claimed on chain itself. Record it, so the rows add up to the chain's total.
        charges = charges.filter((c) => BigInt(c.cumulative) > onChain)
        const e = lastClaimError
        // The failed claim covered the charges from before it; once none is left, it is done.
        if (e && !charges.some((c) => c.at <= e.at)) lastClaimError = undefined
        await this.paid(receiver, e?.transaction ?? '', true, [
          { channelId: snapshot.channelId, from: existing.totalClaimed, to: onChain.toString() },
        ])
      }
      const at = this.now()
      const record: ChannelRecord = {
        channelId: snapshot.channelId,
        config: p.channelConfig,
        chargedCumulativeAmount: next.toString(),
        signedMaxClaimable: p.voucher.maxClaimableAmount,
        signature: p.voucher.signature,
        balance: snapshot.balance,
        totalClaimed: claimed.toString(),
        withdrawRequestedAt: snapshot.withdrawRequestedAt,
        refundNonce: snapshot.refundNonce,
        charges: [...charges, { at, amount: actual.toString(), cumulative: next.toString() }],
        ...(existing?.claimNow ? { claimNow: true } : {}),
        ...(lastClaimError ? { lastClaimError } : {}),
      }
      await this.save(record)
      await this.index(record)
      return record
    }).then(async (record) => {
      if ('channelId' in record) await this.schedule(getAddress(record.config.receiver))
      return record
    })
  }

  /**
   * Asks for a run when the seller's limits will next be reached. The charge is
   * already committed, so a failure here is logged, not returned: the next
   * alarm or payment schedules the run.
   */
  private async schedule(receiver: Address): Promise<void> {
    try {
      const m = this.mustManage()
      const now = this.now()
      const ready = (await this.pending(receiver)).filter((r) => retryAt(r) <= now)
      if (ready.length === 0) return
      await m.wake(this.due(receiver, ready, now) ? now : this.dueAt(receiver, ready))
    } catch (error) {
      console.error(
        'batch-schedule failed',
        JSON.stringify({ payTo: receiver, error: errorName(error) }),
      )
    }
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
   * is found, so one bad channel does not hold up the seller's others. Claims
   * are cumulative on chain, so a claim sent twice never pays twice: the
   * second one claims nothing more.
   */
  private async claim(
    receiver: Address,
    records: ChannelRecord[],
    serialize: <T>(run: () => Promise<T>) => Promise<T>,
    network: PaymentRequirements['network'],
  ): Promise<void> {
    const m = this.mustManage()
    // Queue the sweep before any claim can land, so a run that dies after one lands
    // still pays the seller out. A sweep with nothing claimed finds nothing to settle.
    await this.mutate(() => this.add('bs:sweep', receiver))
    // A claim sent before whose receipt never came may have landed. Reading it back
    // first avoids sending a claim that is already on chain.
    const unsent: ChannelRecord[] = []
    for (const r of records) {
      if (r.lastClaimError?.transaction && (await this.landed(r))) {
        await this.markClaimed(
          receiver,
          [{ id: r.channelId, to: BigInt(r.chargedCumulativeAmount) }],
          r.lastClaimError.transaction,
          true,
        )
      } else {
        unsent.push(r)
      }
    }
    if (unsent.length === 0) return
    const targets = unsent.map((r) => ({ id: r.channelId, to: BigInt(r.chargedCumulativeAmount) }))
    const claims: BatchSettlementVoucherClaim[] = unsent.map((r) => ({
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
      // A full queue is not this claim failing: the run stops and the alarm tries again.
      if (isBusy(error)) throw error
      result = { success: false, errorReason: errorName(error), transaction: '', network }
    }
    // A failed claim may still have landed, so a single channel's claimed total is
    // read back before it counts as failed and its claim is sent again.
    let readBack = false
    if (!result.success && unsent.length === 1 && unsent[0] && (await this.landed(unsent[0]))) {
      // The hash of the claim that most likely landed: this one's, or the one sent before.
      const transaction = result.transaction || unsent[0].lastClaimError?.transaction || ''
      result = { ...result, success: true, errorReason: undefined, transaction }
      readBack = true
    }
    const amount = targets.reduce(
      (sum, t, i) => sum + t.to - BigInt(unsent[i]?.totalClaimed ?? 0),
      0n,
    )
    const message = clip(result.errorMessage)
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
        errorMessage: message,
      }),
    )
    if (result.success) {
      await this.markClaimed(receiver, targets, result.transaction, readBack)
      return
    }
    // Sent, receipt unknown: splitting would send the same claims again before
    // this one is mined. Wait, then read it back. It counts as an attempt, so a
    // claim that never confirms alerts like one that fails.
    const pending = result.errorReason === 'settlement_pending' && result.transaction !== ''
    if (!pending && unsent.length > 1) {
      const half = Math.ceil(unsent.length / 2)
      await this.claim(receiver, unsent.slice(0, half), serialize, network)
      await this.claim(receiver, unsent.slice(half), serialize, network)
      return
    }
    const failed = await this.mutate(async () => {
      const out: ChannelRecord[] = []
      for (const { id } of targets) {
        const r = await this.load(id)
        if (!r) continue
        const attempts = r.lastClaimError?.attempts ?? 0
        r.lastClaimError = {
          at: this.now(),
          reason: result.errorReason ?? 'claim failed',
          attempts: attempts + 1,
          ...(message ? { message } : {}),
          ...(pending ? { transaction: result.transaction } : {}),
        }
        await this.save(r)
        out.push(r)
      }
      return out
    })
    for (const r of failed) {
      const attempts = r.lastClaimError?.attempts ?? 0
      if (attempts === CLAIM_ALERT_ATTEMPTS || r.withdrawRequestedAt !== 0) {
        await this.raise(
          `batch-settlement claim for ${r.channelId} to ${receiver} failed ${attempts} times` +
            `${r.withdrawRequestedAt !== 0 ? ' while the payer is withdrawing' : ''}: ${r.lastClaimError?.reason}`,
        )
      }
    }
  }

  /**
   * Records a landed claim: the claimed total moves up, and the charges it covered
   * go. It keeps a row of what the seller was paid, so the record outlives the logs.
   * A claim read back from the chain carries the hash of the claim sent for it, or
   * '' when none is known.
   */
  private async markClaimed(
    receiver: Address,
    targets: Array<{ id: Hex; to: bigint }>,
    transaction: string,
    readBack = false,
  ) {
    await this.mutate(async () => {
      const channels: Array<{ channelId: Hex; from: string; to: string }> = []
      for (const { id, to } of targets) {
        const r = await this.load(id)
        if (!r) {
          console.error('batch-claim landed for a channel with no record', JSON.stringify({ id }))
          continue
        }
        const claimed = BigInt(r.totalClaimed) > to ? BigInt(r.totalClaimed) : to
        channels.push({ channelId: id, from: r.totalClaimed, to: claimed.toString() })
        r.totalClaimed = claimed.toString()
        // Charges committed while the claim was in flight stay for the next one.
        r.charges = r.charges.filter((c) => BigInt(c.cumulative) > claimed)
        r.claimNow = undefined
        r.lastClaimError = undefined
        await this.save(r)
        if (r.charges.length === 0) await this.unindex(receiver, id)
      }
      await this.paid(receiver, transaction, readBack, channels)
    })
  }

  /**
   * Keeps a row of what a claim paid the seller. Every claim that reaches the chain
   * gets one, so the rows add up to each channel's claimed total. Runs inside `mutate`.
   */
  private async paid(
    receiver: Address,
    transaction: string,
    readBack: boolean,
    channels: Array<{ channelId: Hex; from: string; to: string }>,
  ): Promise<void> {
    const at = this.now()
    // Regulated audit data: kept, never pruned.
    const row = { at, transaction, ...(readBack ? { readBack: true } : {}), channels }
    await this.mustManage().storage.put(`bs:paid:${receiver}:${at}-${randomId().slice(2)}`, row)
    console.log('batch-claimed', JSON.stringify({ payTo: receiver, ...row }))
  }

  /** Whether the chain already holds a claim up to the channel's charged total. */
  private async landed(r: ChannelRecord): Promise<boolean> {
    const onChain = await this.claimedOnChain(r.channelId)
    return onChain !== undefined && onChain >= BigInt(r.chargedCumulativeAmount)
  }

  /** Logs a failure someone must act on, and posts it to the alert webhook when one is set. */
  private async raise(text: string): Promise<void> {
    console.error('batch-alert', text)
    try {
      await this.managed?.alert?.(text)
    } catch (error) {
      console.error('batch-alert not sent', errorName(error))
    }
  }

  /** The channel's claimed total on chain, or undefined when the read fails. */
  private async claimedOnChain(channelId: Hex): Promise<bigint | undefined> {
    try {
      const [, totalClaimed] = (await this.chain.readContract({
        address: BATCH_SETTLEMENT_ADDRESS,
        abi: batchSettlementABI,
        functionName: 'channels',
        args: [channelId],
      })) as readonly [bigint, bigint]
      return totalClaimed
    } catch (error) {
      console.error(
        'batch-claim read-back failed',
        JSON.stringify({ channelId, error: errorName(error) }),
      )
      return undefined
    }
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
      // A full queue is not this sweep failing: the run stops and the alarm tries again.
      if (isBusy(error)) throw error
      result = { success: false, errorReason: errorName(error), transaction: '', network }
    }
    const nothing = !result.success && result.errorReason === `${R}nothing_to_settle`
    console.log(
      'batch-sweep',
      JSON.stringify({
        success: result.success,
        network,
        payTo: receiver,
        amount: result.amount,
        transaction: result.transaction,
        errorReason: result.errorReason,
        errorMessage: clip(result.errorMessage),
      }),
    )
    const { storage } = this.mustManage()
    const failures = `bs:sweepfail:${receiver}`
    const sent = `bs:sweeppending:${receiver}`
    if (result.success || nothing) {
      await this.mutate(async () => {
        // What reached the seller, kept like the claim rows. Nothing left to settle after
        // a sweep sent without a receipt means that sweep landed; its amount is not known.
        const pendingHash = await storage.get<string>(sent)
        const row = result.success
          ? { transaction: result.transaction, amount: result.amount }
          : pendingHash
            ? { transaction: pendingHash, readBack: true }
            : undefined
        if (row) {
          const at = this.now()
          await storage.put(`bs:swept:${receiver}:${at}-${randomId().slice(2)}`, { at, ...row })
        }
        await this.remove('bs:sweep', receiver)
        await storage.delete(failures)
        await storage.delete(sent)
      })
      return
    }
    if (result.errorReason === 'settlement_pending' && result.transaction !== '') {
      // Keep the first: a later sweep queues behind it on the gas key's nonces.
      await this.mutate(async () => {
        if (!(await storage.get<string>(sent))) await storage.put(sent, result.transaction)
      })
    }
    const attempts = ((await storage.get<number>(failures)) ?? 0) + 1
    await storage.put(failures, attempts)
    if (attempts === CLAIM_ALERT_ATTEMPTS) {
      await this.raise(
        `batch-settlement sweep to ${receiver} failed ${attempts} times: ${result.errorReason}`,
      )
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

  /** The seller's indexed channels that still hold charges; `claimDue` unindexes the rest. */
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

/** A channel id as `computeChannelId` writes it: 32 bytes of lowercase hex. */
function isCanonicalId(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value)
}

function isManaged(requirements: PaymentRequirements): boolean {
  return requirements.extra?.voucherManager === 'facilitator'
}

/**
 * The channel's charged total for rule 12: the ledger's, or the chain's claimed total
 * when that is higher, as when the seller claims a voucher on chain itself.
 */
function watermark(record: ChannelRecord | undefined, snapshot: Snapshot): bigint {
  const onChain = BigInt(snapshot.totalClaimed)
  if (!record) return onChain
  const charged = BigInt(record.chargedCumulativeAmount)
  return charged > onChain ? charged : onChain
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

/** A library error message fit to log: no URLs (an RPC URL can carry a key), and short. */
function clip(message: string | undefined): string | undefined {
  return message?.replace(/https?:\/\/\S+/g, '<url>').slice(0, 300)
}

function errorName(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message.replace(/https?:\/\/\S+/g, '<url>')}`
    : String(error)
}

/** The settlement queue's `Busy`, matched by name: facilitator.ts imports this file. */
function isBusy(error: unknown): boolean {
  return error instanceof Error && error.name === 'Busy'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
