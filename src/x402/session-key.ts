/**
 * x402's `exact` scheme with `assetTransferMethod: "erc7710"`: a payment is a delegation chain
 * the facilitator redeems through the Delegation Manager, and the payer's smart account runs
 * `transfer(payTo, amount)`. The kit signs it with a session key (`../evm/delegation.ts`).
 */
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

/** The gas a settlement may use; a chain the kit grants settles in well under it. */
export const ERC7710_SETTLE_GAS = 600_000n

/** The longest delegation chain the facilitator redeems: a payment, its grant, and two above. */
const MAX_CHAIN = 4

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
 * The facilitator side: verifies and settles `erc7710` payments, and hands every other `exact`
 * payment to `inner`. It redeems only through the Delegation Framework's Delegation Manager, only
 * caveats from its known enforcers, and only for a payer whose code is the framework's EIP-7702
 * account, so the chain runs the same code it simulated. A settlement then pays the gas of one
 * `redeemDelegations` call, capped at `ERC7710_SETTLE_GAS`.
 */
export class Erc7710FacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = 'exact'
  readonly caipFamily: string

  constructor(
    private readonly signer: FacilitatorEvmSigner,
    private readonly inner: SchemeNetworkFacilitator,
  ) {
    this.caipFamily = inner.caipFamily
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
    const transaction = await this.signer.writeContract({
      address: DELEGATION_FRAMEWORK.delegationManager,
      abi: delegationManagerAbi,
      functionName: 'redeemDelegations',
      args: checked.args,
      gas: ERC7710_SETTLE_GAS,
    })
    const receipt = await this.signer.waitForTransactionReceipt({ hash: transaction })
    if (receipt.status !== 'success') {
      return {
        success: false,
        errorReason: 'erc7710_redeem_reverted',
        errorMessage: 'the redemption reverted on chain',
        transaction,
        network,
        payer: checked.payer,
      }
    }
    return {
      success: true,
      transaction,
      network,
      payer: checked.payer,
      amount: requirements.amount,
    }
  }

  /** Checks the payload's shape and chain, then simulates the redemption. */
  private async check(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<
    | { payer: Address; args: readonly [readonly Hex[], readonly Hex[], readonly Hex[]] }
    | { invalidReason: string; invalidMessage: string }
  > {
    const refuse = (invalidMessage: string) => ({
      invalidReason: 'invalid_erc7710_payment',
      invalidMessage,
    })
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
    if (!isAddress(requirements.asset) || !isAddress(requirements.payTo)) {
      return refuse('the offer names no token or payee address')
    }
    let chain: Delegation[]
    try {
      chain = decodePermissionContext(permissionContext)
    } catch {
      return refuse('the permission context is not a delegation chain')
    }
    if (chain.length > MAX_CHAIN) return refuse(`the chain is longer than ${MAX_CHAIN} delegations`)
    const payer = (chain[chain.length - 1] as Delegation).delegator
    if (payer !== getAddress(delegator)) return refuse('the delegator is not the root of the chain')
    for (const delegation of chain) {
      const unknown = unknownEnforcer(delegation)
      if (unknown)
        return refuse(`caveat enforcer ${unknown} is not a Delegation Framework enforcer`)
      const code = await this.signer.getCode({ address: delegation.delegator })
      const smart = isSmartAccountCode(code)
      if (
        delegation.delegator === payer ? !smart : !(smart || code === undefined || code === '0x')
      ) {
        return refuse(`${delegation.delegator} is not an EOA or the framework's EIP-7702 account`)
      }
    }
    const args = redeemTransferArgs({
      permissionContext,
      token: getAddress(requirements.asset),
      payTo: getAddress(requirements.payTo),
      amount: BigInt(requirements.amount),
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
      return {
        invalidReason: 'erc7710_redeem_refused',
        invalidMessage: `the redemption would revert: ${revertReason(error)}`,
      }
    }
    return { payer, args }
  }
}

/** The first caveat enforcer, a logical-OR group's included, the framework did not deploy. */
function unknownEnforcer(delegation: Delegation): Address | undefined {
  let enforcers: Address[]
  try {
    enforcers = caveatEnforcers(delegation)
  } catch {
    return DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper
  }
  return enforcers.find((enforcer) => !KNOWN_ENFORCERS.has(enforcer))
}

function revertReason(error: unknown): string {
  if (error instanceof BaseError) {
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError)
    if (reverted instanceof ContractFunctionRevertedError) {
      return reverted.data?.errorName ?? reverted.reason ?? reverted.shortMessage
    }
    return error.shortMessage
  }
  return error instanceof Error ? error.message : String(error)
}
