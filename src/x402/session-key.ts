/**
 * x402's `exact` scheme with `assetTransferMethod: "erc7710"`: a payment is a delegation chain
 * the facilitator redeems through the Delegation Manager, and the payer's smart account runs
 * `transfer(payTo, amount)`. The kit signs it with a session key (`../evm/delegation.ts`).
 */
import type { PendingSettlementStore } from '@x402/core/facilitator'
import type {
  Network,
  PaymentPayload,
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeNetworkClient,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from '@x402/core/types'
import type { FacilitatorEvmSigner } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/server'
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  type Hex,
  isAddress,
  isHex,
  keccak256,
  maxUint256,
  numberToHex,
  toHex,
  type WalletClient,
} from 'viem'

import {
  caveatEnforcers,
  DELEGATION_FRAMEWORK,
  type Delegation,
  decodePermissionContext,
  delegationManagerAbi,
  isSmartAccountCode,
  redeemTransferArgs,
  type SessionPermission,
  signPaymentDelegation,
} from '../evm/delegation.js'

/** The x402 `exact` transfer method for a payment through an ERC-7710 delegation. */
export const ERC7710_METHOD = 'erc7710'

/**
 * The gas a settlement may use. A kit grant with the most payees settles in about 710,000 on
 * Base Sepolia, measured by test/session-keys.test.ts.
 */
export const ERC7710_SETTLE_GAS = 1_000_000n

/** The longest delegation chain the facilitator redeems: a payment, its grant, and two above. */
const MAX_CHAIN = 4

/**
 * The largest permission context and the most caveat enforcers a chain may carry, logical-OR
 * groups' included. A kit payment under a grant with the most payees uses 22 enforcers; the bounds
 * keep a redemption that simulates under the node's gas limit inside `ERC7710_SETTLE_GAS`.
 */
const MAX_CONTEXT_BYTES = 16_384
const MAX_ENFORCERS = 24

const KNOWN_ENFORCERS: ReadonlySet<string> = new Set(Object.values(DELEGATION_FRAMEWORK.enforcers))

/** The client side: signs an `erc7710` offer with the agent's session key. */
export class SessionKeyEvmScheme implements SchemeNetworkClient {
  readonly scheme = 'exact'

  constructor(
    private readonly walletClient: WalletClient,
    private readonly permission: SessionPermission,
    private readonly chainId: number,
  ) {}

  async createPaymentPayload(
    x402Version: number,
    requirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    if (requirements.extra?.assetTransferMethod !== ERC7710_METHOD) {
      throw new Error('a session key pays only the exact scheme with the erc7710 method')
    }
    const amount = BigInt(requirements.amount)
    if (
      context?.maxAmountPerPayment !== undefined &&
      amount > BigInt(context.maxAmountPerPayment)
    ) {
      throw new Error(`${amount} is over the most one payment may cost`)
    }
    const payload = await signPaymentDelegation({
      walletClient: this.walletClient,
      chainId: this.chainId,
      permission: this.permission,
      payTo: getAddress(requirements.payTo),
      amount,
      validUntil: Math.floor(Date.now() / 1000) + requirements.maxTimeoutSeconds,
    })
    return { x402Version, payload }
  }
}

/**
 * The seller side: x402's `exact` EVM server scheme, which also lets a route offer the `erc7710`
 * method beside Permit2.
 */
export class TgbpExactEvmServerScheme extends ExactEvmScheme {
  constructor() {
    super()
    // The library lists the methods a route may offer; erc7710 settles in one call, as authorization.
    Object.assign(this, {
      paymentFlows: {
        ...this.paymentFlows,
        [ERC7710_METHOD]: { supported: ['authorization'], default: 'authorization' },
      },
    })
  }
}

/**
 * The facilitator side: verifies and settles `erc7710` payments of `asset`, and hands every other
 * `exact` payment to `inner`. It redeems only through the Delegation Framework's Delegation
 * Manager, only caveats from its known enforcers, and only for a payer whose code is the
 * framework's EIP-7702 account, so the chain runs the same code it simulated. A settlement then
 * pays the gas of one `redeemDelegations` call, capped at `ERC7710_SETTLE_GAS`. A redemption it
 * broadcast but could not confirm goes in `pending`, keyed on the permission context, so a retry
 * reconciles against that transaction instead of reporting a spent delegation as refused.
 */
export class Erc7710FacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = 'exact'
  readonly caipFamily: string

  private readonly asset: Address

  constructor(
    private readonly signer: FacilitatorEvmSigner,
    private readonly inner: SchemeNetworkFacilitator,
    asset: Address,
    private readonly pending: PendingSettlementStore,
  ) {
    this.caipFamily = inner.caipFamily
    this.asset = getAddress(asset)
  }

  getExtra(network: Network): Record<string, unknown> | undefined {
    return this.inner.getExtra(network)
  }

  getSigners(network: string): string[] {
    return this.inner.getSigners(network)
  }

  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    if (requirements.extra?.assetTransferMethod !== ERC7710_METHOD) {
      return this.inner.verify(payload, requirements)
    }
    const checked = await this.check(payload, requirements)
    if ('invalidReason' in checked) return { isValid: false, ...checked }
    return { isValid: true, payer: checked.payer }
  }

  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    if (requirements.extra?.assetTransferMethod !== ERC7710_METHOD) {
      return this.inner.settle(payload, requirements)
    }
    const network = requirements.network as SettleResponse['network']
    const context = (payload.payload as Record<string, unknown> | null)?.permissionContext
    const key = typeof context === 'string' ? settlementKey(context, requirements) : undefined
    const broadcast = key && (await this.pending.get(key))
    if (key && broadcast) {
      return this.confirm(
        key,
        broadcast as Hex,
        network,
        requirements.amount,
        rootDelegator(context as string),
      )
    }
    const checked = await this.check(payload, requirements)
    if ('invalidReason' in checked) {
      return {
        success: false,
        errorReason: checked.invalidReason,
        errorMessage: checked.invalidMessage,
        transaction: '',
        network,
      }
    }
    let transaction: Hex
    try {
      transaction = await this.signer.writeContract({
        address: DELEGATION_FRAMEWORK.delegationManager,
        abi: delegationManagerAbi,
        functionName: 'redeemDelegations',
        args: checked.args,
        gas: ERC7710_SETTLE_GAS,
      })
    } catch (error) {
      return {
        success: false,
        errorReason: 'erc7710_broadcast_failed',
        errorMessage: `the redemption was not broadcast: ${revertReason(error)}`,
        transaction: '',
        network,
        payer: checked.payer,
      }
    }
    await this.pending.set(checked.key, transaction)
    return this.confirm(checked.key, transaction, network, requirements.amount, checked.payer)
  }

  /** Waits for a broadcast redemption; one it cannot confirm stays pending for the retry. */
  private async confirm(
    key: string,
    transaction: Hex,
    network: SettleResponse['network'],
    amount: string,
    payer: unknown,
  ): Promise<SettleResponse> {
    const payerField = typeof payer === 'string' && isAddress(payer) ? getAddress(payer) : undefined
    let status: string
    try {
      status = (await this.signer.waitForTransactionReceipt({ hash: transaction })).status
    } catch (error) {
      return {
        success: false,
        errorReason: 'settlement_pending',
        errorMessage: `redemption ${transaction} is not confirmed yet: ${revertReason(error)}`,
        transaction,
        network,
        payer: payerField,
      }
    }
    await this.pending.delete(key)
    if (status !== 'success') {
      return {
        success: false,
        errorReason: 'erc7710_redeem_reverted',
        errorMessage: 'the redemption reverted on chain',
        transaction,
        network,
        payer: payerField,
      }
    }
    return { success: true, transaction, network, payer: payerField, amount }
  }

  /** Checks the payload's shape and chain, then simulates the redemption. */
  private async check(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<
    | {
        payer: Address
        key: string
        args: readonly [readonly Hex[], readonly Hex[], readonly Hex[]]
      }
    | { invalidReason: string; invalidMessage: string }
  > {
    const refuse = (invalidMessage: string) => ({
      invalidReason: 'invalid_erc7710_payment',
      invalidMessage,
    })
    if (typeof payload.payload !== 'object' || payload.payload === null) {
      return refuse('the payload is not an object')
    }
    const { delegationManager, permissionContext, delegator } = payload.payload as Record<
      string,
      unknown
    >
    if (
      typeof delegationManager !== 'string' ||
      !isAddress(delegationManager) ||
      getAddress(delegationManager) !== DELEGATION_FRAMEWORK.delegationManager
    ) {
      return refuse(`the delegation manager must be ${DELEGATION_FRAMEWORK.delegationManager}`)
    }
    if (typeof delegator !== 'string' || !isAddress(delegator)) return refuse('no delegator')
    if (typeof permissionContext !== 'string' || !isHex(permissionContext)) {
      return refuse('the permission context is not hex')
    }
    if ((permissionContext.length - 2) / 2 > MAX_CONTEXT_BYTES) {
      return refuse(`the permission context is over ${MAX_CONTEXT_BYTES} bytes`)
    }
    if (!isAddress(requirements.asset) || getAddress(requirements.asset) !== this.asset) {
      return refuse(`this facilitator settles ${this.asset} only`)
    }
    if (!isAddress(requirements.payTo)) return refuse('the offer names no payee address')
    const amount = /^[1-9][0-9]{0,77}$/.test(requirements.amount) ? BigInt(requirements.amount) : 0n
    if (amount === 0n || amount > maxUint256) {
      return refuse('the amount must be a whole number of base units above zero')
    }
    let chain: Delegation[]
    try {
      chain = decodePermissionContext(permissionContext)
    } catch (error) {
      return refuse(
        `the permission context is not a delegation chain: ${error instanceof Error ? error.message : error}`,
      )
    }
    if (chain.length > MAX_CHAIN) return refuse(`the chain is longer than ${MAX_CHAIN} delegations`)
    const payer = (chain[chain.length - 1] as Delegation).delegator
    if (payer !== getAddress(delegator)) return refuse('the delegator is not the root of the chain')
    let enforcers = 0
    for (const delegation of chain) {
      let used: Address[]
      try {
        used = caveatEnforcers(delegation)
      } catch {
        return refuse('a logical-OR caveat has terms that do not decode')
      }
      const unknown = used.find((enforcer) => !KNOWN_ENFORCERS.has(enforcer))
      if (unknown) {
        return refuse(`caveat enforcer ${unknown} is not a Delegation Framework enforcer`)
      }
      enforcers += used.length
      if (enforcers > MAX_ENFORCERS) {
        return refuse(`the chain has more than ${MAX_ENFORCERS} caveat enforcers`)
      }
      const code = await this.signer.getCode({ address: delegation.delegator })
      const smart = isSmartAccountCode(code)
      if (
        delegation.delegator === payer ? !smart : !(smart || code === undefined || code === '0x')
      ) {
        return refuse(`${delegation.delegator} is not an EOA or the framework's EIP-7702 account`)
      }
    }
    // Single use is what stops a replay, so the facilitator settles only a payment the chain counts.
    const single = chain[0]?.caveats.some(
      (caveat) =>
        caveat.enforcer === DELEGATION_FRAMEWORK.enforcers.limitedCalls &&
        caveat.terms.toLowerCase() === numberToHex(1n, { size: 32 }),
    )
    if (!single) return refuse('the payment delegation is not limited to one call')
    const args = redeemTransferArgs({
      permissionContext,
      token: getAddress(requirements.asset),
      payTo: getAddress(requirements.payTo),
      amount,
    })
    try {
      await this.signer.readContract({
        address: DELEGATION_FRAMEWORK.delegationManager,
        abi: delegationManagerAbi,
        functionName: 'redeemDelegations',
        args,
        account: this.signer.getAddresses()[0],
      })
    } catch (error) {
      // Only a revert is a refusal. An RPC failure is not an answer, so it throws.
      if (
        !(
          error instanceof BaseError &&
          error.walk((e) => e instanceof ContractFunctionRevertedError)
        )
      ) {
        throw error
      }
      return {
        invalidReason: 'erc7710_redeem_refused',
        invalidMessage: `the redemption would revert: ${revertReason(error)}`,
      }
    }
    return { payer, key: settlementKey(permissionContext, requirements), args }
  }
}

/**
 * The pending-settlement key: the permission context and what the settlement pays, so a retry
 * reconciles only the same payment.
 */
function settlementKey(context: string, requirements: PaymentRequirements): string {
  const paid = [context, requirements.asset, requirements.payTo, requirements.amount]
  return `erc7710:${keccak256(toHex(paid.join(':').toLowerCase()))}`
}

/** The account that pays: the delegator of the chain's root delegation. */
function rootDelegator(context: string): Address | undefined {
  try {
    const chain = decodePermissionContext(context as Hex)
    return chain[chain.length - 1]?.delegator
  } catch {
    return undefined
  }
}

function revertReason(error: unknown): string {
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError)
    if (reverted instanceof ContractFunctionRevertedError) {
      // A require-string revert decodes as errorName "Error", with the text in reason.
      return (
        reverted.reason ?? reverted.data?.errorName ?? reverted.signature ?? reverted.shortMessage
      )
    }
    return error.shortMessage
  }
  return error instanceof Error ? error.message : String(error)
}
