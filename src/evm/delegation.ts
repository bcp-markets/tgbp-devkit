/**
 * Session keys for agent payments: an ERC-7715 session permission, kept as an ERC-7710
 * delegation on the MetaMask Delegation Framework v1.3.0.
 *
 * The owner's account becomes a smart account through EIP-7702, and grants the agent's key a
 * delegation whose caveats the chain enforces on every payment: tGBP only, at most an amount per
 * period, to listed payees only, until an expiry. For each payment the agent signs a second
 * delegation, to any redeemer, for exactly one `transfer(payTo, amount)`. The facilitator redeems
 * the chain of the two, and the owner's account runs the transfer. A stolen agent key can spend
 * no more than the grant allows, and the owner can revoke the grant on chain.
 *
 * ERC-7715 and ERC-7710 are Drafts, so this is a testnet pilot.
 */
import {
  type Address,
  bytesToBigInt,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  getAddress,
  type Hash,
  type Hex,
  hashStruct,
  isAddress,
  isHex,
  numberToHex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem'

import { TgbpKitError } from '../errors.js'
import type { EvmTokenDeployment } from '../registry/index.js'
import { assertClientChain } from './checks.js'

/**
 * The Delegation Framework v1.3.0 contracts the kit uses. They sit at the same addresses on
 * every chain MetaMask deployed v1.3.0 to, Base Sepolia among them.
 */
export const DELEGATION_FRAMEWORK = {
  version: '1.3.0',
  delegationManager: '0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3',
  /** The EIP-7702 account code: it accepts a signature only from the account's own key. */
  statelessDeleGator: '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B',
  enforcers: {
    allowedCalldata: '0xc2b0d624c1c4319760C96503BA27C347F3260f55',
    erc20PeriodTransfer: '0x474e3Ae7E169e940607cC624Da8A15Eb120139aB',
    exactCalldata: '0x99F2e9bF15ce5eC84685604836F71aB835DBBdED',
    limitedCalls: '0x04658B29F6b82ed55274221a06Fc97D318E25416',
    logicalOrWrapper: '0xE1302607a3251AF54c3a6e69318d6aa07F5eB46c',
    timestamp: '0x1046bb45C8d673d4ea75321280DB34899413c069',
  },
} as const satisfies {
  version: string
  delegationManager: Address
  statelessDeleGator: Address
  enforcers: Record<string, Address>
}

/** The delegate that lets anyone redeem a delegation, so a payment needs no facilitator address. */
export const ANY_DELEGATE: Address = '0x0000000000000000000000000000000000000a11'

/** The authority of a delegation that starts a chain. */
export const ROOT_AUTHORITY: Hex = `0x${'f'.repeat(64)}`

/** ERC-7579 single call, default execution: the only mode the transfer caveats accept. */
export const SINGLE_DEFAULT_MODE: Hex = `0x${'0'.repeat(64)}`

/** The most payees one grant may list; each costs a caveat group on every payment. */
export const MAX_SESSION_PAYEES = 16

export interface Caveat {
  enforcer: Address
  terms: Hex
  /** Set by the redeemer, outside the signature. */
  args: Hex
}

export interface Delegation {
  delegate: Address
  delegator: Address
  authority: Hex
  caveats: Caveat[]
  salt: bigint
  signature: Hex
}

/** The session permission's one permission type, as MetaMask's Advanced Permissions name it. */
export interface Erc20PeriodicPermission {
  type: 'erc20-token-periodic'
  isAdjustmentAllowed: false
  data: {
    tokenAddress: Address
    /** Base units per period, hex. */
    periodAmount: Hex
    /** Seconds. */
    periodDuration: number
    /** Unix seconds when the first period starts. */
    startTime: number
    justification: string
  }
}

/** ERC-7715's expiry rule, and the kit's payee rule, which no ERC defines yet. */
export type SessionPermissionRule =
  | { type: 'expiry'; data: { timestamp: number } }
  | { type: 'payees'; data: { addresses: Address[] } }

/** An ERC-7715 permission request (`wallet_requestExecutionPermissions`), JSON-safe. */
export interface SessionPermissionRequest {
  chainId: Hex
  /** The owner's smart account, which pays. */
  from: Address
  /** The agent's session key. */
  to: Address
  permission: Erc20PeriodicPermission
  rules: SessionPermissionRule[]
}

/**
 * The granted permission, in ERC-7715's response shape. `context` is the ERC-7710 permission
 * context: the signed delegation chain the agent redeems through. It is JSON-safe, so the owner
 * can hand it to the agent as a file.
 */
export interface SessionPermission extends SessionPermissionRequest {
  context: Hex
  dependencies: []
  delegationManager: Address
}

export interface SessionPermissionParams {
  token: EvmTokenDeployment
  /** The owner's smart account. */
  owner: string
  /** The agent's session key. */
  agent: string
  /** The most the agent may pay per period, in base units. */
  periodAmount: bigint
  /** The period, in seconds: 86400 for a daily cap. */
  periodDuration: number
  /** Unix seconds after which no payment goes through. */
  expiry: number
  /** The only addresses the agent may pay. */
  payees: readonly string[]
  /** Unix seconds when the first period starts. Defaults to now. */
  startTime?: number
  /** Why the owner grants it, for a wallet to show. */
  justification?: string
}

/** Builds the ERC-7715 request for a session permission, and checks its terms. */
export function sessionPermissionRequest({
  token,
  owner,
  agent,
  periodAmount,
  periodDuration,
  expiry,
  payees,
  startTime = Math.floor(Date.now() / 1000),
  justification = 'Pay x402 sellers in tGBP',
}: SessionPermissionParams): SessionPermissionRequest {
  assertTestnet(token)
  const from = address(owner, 'owner')
  const to = address(agent, 'agent')
  if (from === to) throw new RangeError('the agent key must not be the owner account')
  if (periodAmount <= 0n) throw new RangeError('periodAmount must be more than zero')
  if (!Number.isSafeInteger(periodDuration) || periodDuration <= 0) {
    throw new RangeError('periodDuration must be a positive whole number of seconds')
  }
  if (!Number.isSafeInteger(startTime) || startTime <= 0) {
    throw new RangeError('startTime must be unix seconds')
  }
  if (!Number.isSafeInteger(expiry) || expiry <= startTime) {
    throw new RangeError('expiry must be unix seconds after startTime')
  }
  if (payees.length === 0 || payees.length > MAX_SESSION_PAYEES) {
    throw new RangeError(`list between 1 and ${MAX_SESSION_PAYEES} payees`)
  }
  const addresses = payees.map((payee) => address(payee, 'payee'))
  if (new Set(addresses).size !== addresses.length) throw new RangeError('payees repeat')
  if (addresses.includes(from)) throw new RangeError('the owner account cannot be a payee')
  // A stolen session key could otherwise pay itself the whole cap each period.
  if (addresses.includes(to)) throw new RangeError('the agent key cannot be a payee')
  return {
    chainId: numberToHex(token.chainId),
    from,
    to,
    permission: {
      type: 'erc20-token-periodic',
      isAdjustmentAllowed: false,
      data: {
        tokenAddress: getAddress(token.address),
        periodAmount: numberToHex(periodAmount),
        periodDuration,
        startTime,
        justification,
      },
    },
    rules: [
      { type: 'expiry', data: { timestamp: expiry } },
      { type: 'payees', data: { addresses } },
    ],
  }
}

/**
 * Makes the owner's account a smart account by EIP-7702, pointing its code at the Delegation
 * Framework's stateless DeleGator. The address, key and tGBP stay the same. The owner signs and
 * pays gas for one transaction; an account already pointed there sends none.
 */
export async function upgradeToSmartAccount({
  publicClient,
  walletClient,
}: {
  publicClient: PublicClient
  /** The owner's key, as a local account. */
  walletClient: WalletClient
}): Promise<{ account: Address; hash?: Hash }> {
  const account = walletClient.account
  if (account?.type !== 'local') {
    throw new Error(
      'upgradeToSmartAccount needs a local account to sign the EIP-7702 authorization',
    )
  }
  const chainId = await publicClient.getChainId()
  if ((await walletClient.getChainId()) !== chainId) {
    throw new Error('walletClient and publicClient are on different chains')
  }
  const code = await publicClient.getCode({ address: account.address })
  if (isSmartAccountCode(code)) return { account: account.address }
  if (code !== undefined && code !== '0x') {
    throw new Error(`${account.address} already has code; it cannot be upgraded here`)
  }
  const authorization = await walletClient.signAuthorization({
    account,
    contractAddress: DELEGATION_FRAMEWORK.statelessDeleGator,
    executor: 'self',
  })
  const hash = await walletClient.sendTransaction({
    account,
    chain: walletClient.chain,
    authorizationList: [authorization],
    to: account.address,
    data: '0x',
  })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`the upgrade transaction ${hash} reverted`)
  if (!isSmartAccountCode(await publicClient.getCode({ address: account.address }))) {
    throw new Error(`${account.address} does not point at the DeleGator after ${hash}`)
  }
  return { account: account.address, hash }
}

/** True when `code` is an EIP-7702 pointer to the Delegation Framework's stateless DeleGator. */
export function isSmartAccountCode(code: Hex | undefined): boolean {
  return (
    code?.toLowerCase() ===
    `0xef0100${DELEGATION_FRAMEWORK.statelessDeleGator.slice(2)}`.toLowerCase()
  )
}

/**
 * Grants the request: the owner's smart account signs a delegation to the agent's key, with
 * caveats the chain enforces on every payment. The owner keeps the returned permission's
 * `context` to revoke it, and gives the whole permission to the agent.
 */
export async function grantSessionPermission({
  publicClient,
  walletClient,
  request,
}: {
  publicClient: PublicClient
  /** The owner's key. */
  walletClient: WalletClient
  request: SessionPermissionRequest
}): Promise<SessionPermission> {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  if (getAddress(account.address) !== request.from) {
    throw new Error(
      `the request is from ${request.from}, but walletClient signs as ${account.address}`,
    )
  }
  const chainId = await publicClient.getChainId()
  if (numberToHex(chainId) !== request.chainId) {
    throw new Error(`the request is for chain ${request.chainId}, but the client is on ${chainId}`)
  }
  if (!isSmartAccountCode(await publicClient.getCode({ address: request.from }))) {
    throw new Error(`${request.from} is not a smart account yet: run upgradeToSmartAccount first`)
  }
  const terms = permissionTerms(request)
  const root = await signDelegation(walletClient, chainId, {
    delegate: request.to,
    delegator: request.from,
    authority: ROOT_AUTHORITY,
    caveats: rootCaveats(terms),
    salt: randomSalt(),
  })
  return {
    ...request,
    context: encodePermissionContext([root]),
    dependencies: [],
    delegationManager: DELEGATION_FRAMEWORK.delegationManager,
  }
}

/**
 * The agent's signature for one payment: a delegation, under the session permission, that lets
 * anyone run exactly `transfer(payTo, amount)` on tGBP once, until `validUntil`. Returns the
 * x402 `erc7710` payload. The chain still checks the grant's caveats when it settles.
 */
export async function signPaymentDelegation({
  walletClient,
  chainId,
  permission,
  payTo,
  amount,
  validUntil,
}: {
  /** The agent's session key. */
  walletClient: WalletClient
  chainId: number
  permission: SessionPermission
  payTo: Address
  amount: bigint
  /** Unix seconds. */
  validUntil: number
}): Promise<{ delegationManager: Address; permissionContext: Hex; delegator: Address }> {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  const chain = decodePermissionContext(permission.context)
  const root = chain[chain.length - 1] as Delegation
  const first = chain[0] as Delegation
  if (first.delegate !== getAddress(account.address)) {
    throw new Error(`the session permission is for ${first.delegate}, not ${account.address}`)
  }
  const group = payeeGroup(root, payTo)
  if (group === undefined) throw new RangeError(`${payTo} is not a payee of the session permission`)
  const leaf = await signDelegation(walletClient, chainId, {
    delegate: ANY_DELEGATE,
    delegator: first.delegate,
    authority: delegationHash(first),
    caveats: [
      caveat(DELEGATION_FRAMEWORK.enforcers.exactCalldata, transferCalldata(payTo, amount)),
      caveat(
        DELEGATION_FRAMEWORK.enforcers.limitedCalls,
        encodeAbiParameters([{ type: 'uint256' }], [1n]),
      ),
      caveat(DELEGATION_FRAMEWORK.enforcers.timestamp, timestampTerms(validUntil)),
    ],
    salt: randomSalt(),
  })
  return {
    delegationManager: DELEGATION_FRAMEWORK.delegationManager,
    permissionContext: encodePermissionContext([leaf, ...withPayeeArgs(chain, group)]),
    delegator: root.delegator,
  }
}

/**
 * Revokes the session permission on chain: the owner's account disables the delegation it
 * signed, and every later payment under it reverts. Sent from the owner's key, which pays gas.
 */
export async function revokeSessionPermission({
  publicClient,
  walletClient,
  permission,
}: {
  publicClient: PublicClient
  walletClient: WalletClient
  permission: SessionPermission
}): Promise<{ hash: Hash; receipt: TransactionReceipt }> {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  const root = ownerDelegation(permission)
  if (root.delegator !== getAddress(account.address)) {
    throw new Error(`only ${root.delegator} can revoke this permission`)
  }
  const hash = await walletClient.writeContract({
    account,
    chain: walletClient.chain,
    address: DELEGATION_FRAMEWORK.delegationManager,
    abi: delegationManagerAbi,
    functionName: 'disableDelegation',
    args: [root],
  })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`the revoke transaction ${hash} reverted`)
  return { hash, receipt }
}

export interface SessionPermissionState {
  /** Base units the agent can still pay in the current period. */
  available: bigint
  revoked: boolean
  /** Unix seconds after which no payment goes through. */
  expiry: number
  payees: Address[]
  owner: Address
}

/** Reads what the chain will let the agent pay now under the permission. */
/**
 * Checks a session permission before any payment uses it: it decodes as a kit grant of `token`,
 * on a testnet, whose root delegator is `from` and whose delegate is `to`. Throws a TypeError
 * naming what is wrong.
 */
export function assertSessionPermission(
  token: EvmTokenDeployment,
  permission: SessionPermission,
): void {
  assertTestnet(token)
  let root: Delegation
  let terms: PermissionTerms
  try {
    root = ownerDelegation(permission)
    terms = rootTerms(root)
  } catch (cause) {
    throw new TypeError(
      `the session permission is malformed: ${cause instanceof Error ? cause.message : cause}`,
      { cause },
    )
  }
  if (terms.token !== getAddress(token.address)) {
    throw new TypeError(
      `the session permission is for ${terms.token}, not tGBP at ${token.address}`,
    )
  }
  if (!isAddress(permission.from) || getAddress(permission.from) !== root.delegator) {
    throw new TypeError(`the session permission's from is not ${root.delegator}, its grantor`)
  }
  if (!isAddress(permission.to) || getAddress(permission.to) !== root.delegate) {
    throw new TypeError(`the session permission's to is not ${root.delegate}, its session key`)
  }
}

/** ERC-7715 and ERC-7710 are Drafts, and the kit checks the framework on testnets only. */
function assertTestnet(token: EvmTokenDeployment): void {
  if (token.network !== 'testnet') {
    throw new RangeError(`session keys run on testnets only, not ${token.chain}`)
  }
}

export async function readSessionPermission(
  publicClient: PublicClient,
  token: EvmTokenDeployment,
  permission: SessionPermission,
): Promise<SessionPermissionState> {
  await assertClientChain(publicClient, token)
  const root = ownerDelegation(permission)
  const terms = rootTerms(root)
  if (terms.token !== getAddress(token.address)) {
    throw new Error(`the session permission is for ${terms.token}, not tGBP at ${token.address}`)
  }
  const hash = delegationHash(root)
  const [revoked, [available]] = await Promise.all([
    publicClient.readContract({
      address: DELEGATION_FRAMEWORK.delegationManager,
      abi: delegationManagerAbi,
      functionName: 'disabledDelegations',
      args: [hash],
    }),
    publicClient.readContract({
      address: DELEGATION_FRAMEWORK.enforcers.erc20PeriodTransfer,
      abi: periodEnforcerAbi,
      functionName: 'getAvailableAmount',
      args: [hash, DELEGATION_FRAMEWORK.delegationManager, terms.periodTerms],
    }),
  ])
  return { available, revoked, expiry: terms.expiry, payees: terms.payees, owner: root.delegator }
}

/** The `redeemDelegations` arguments that settle an `erc7710` payment: one `token.transfer`. */
export function redeemTransferArgs({
  permissionContext,
  token,
  payTo,
  amount,
}: {
  permissionContext: Hex
  token: Address
  payTo: Address
  amount: bigint
}): readonly [readonly Hex[], readonly Hex[], readonly Hex[]] {
  return [
    [permissionContext],
    [SINGLE_DEFAULT_MODE],
    [encodePacked(['address', 'uint256', 'bytes'], [token, 0n, transferCalldata(payTo, amount)])],
  ]
}

/** The `redeemDelegations` call that settles an `erc7710` payment. */
export function redeemTransferCall(params: Parameters<typeof redeemTransferArgs>[0]): {
  to: Address
  data: Hex
} {
  return {
    to: DELEGATION_FRAMEWORK.delegationManager,
    data: encodeFunctionData({
      abi: delegationManagerAbi,
      functionName: 'redeemDelegations',
      args: redeemTransferArgs(params),
    }),
  }
}

/**
 * Every caveat enforcer a delegation calls, a logical-OR caveat's grouped ones included. Throws
 * when a logical-OR caveat's terms do not decode.
 */
export function caveatEnforcers(delegation: Delegation): Address[] {
  return delegation.caveats.flatMap(({ enforcer, terms }) => {
    if (enforcer !== DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper) return [enforcer]
    const [groups] = decodeAbiParameters(caveatGroupsParams, terms)
    return [
      enforcer,
      ...groups.flatMap((group) => group.caveats.map((c) => getAddress(c.enforcer))),
    ]
  })
}

/** The delegation chain in a permission context, first the redeemer's, last the root. */
export function decodePermissionContext(context: Hex): Delegation[] {
  if (!isHex(context))
    throw new TgbpKitError('PAYMENT_REFUSED', 'the permission context is not hex')
  let decoded: readonly Delegation[]
  try {
    ;[decoded] = decodeAbiParameters(permissionContextParams, context) as unknown as [
      readonly Delegation[],
    ]
  } catch (cause) {
    throw new TgbpKitError('PAYMENT_REFUSED', 'the permission context is not a delegation chain', {
      cause,
    })
  }
  if (decoded.length === 0) {
    throw new TgbpKitError('PAYMENT_REFUSED', 'the permission context holds no delegation')
  }
  return decoded.map((delegation) => ({
    ...delegation,
    delegate: getAddress(delegation.delegate),
    delegator: getAddress(delegation.delegator),
    caveats: delegation.caveats.map((c) => ({ ...c, enforcer: getAddress(c.enforcer) })),
  }))
}

export function encodePermissionContext(chain: readonly Delegation[]): Hex {
  return encodeAbiParameters(permissionContextParams, [chain])
}

/** The EIP-712 struct hash the Delegation Manager keys a delegation by. */
export function delegationHash(delegation: Delegation): Hash {
  return hashStruct({
    primaryType: 'Delegation',
    types: delegationTypes,
    data: {
      ...delegation,
      caveats: delegation.caveats.map(({ enforcer, terms }) => ({ enforcer, terms })),
    },
  })
}

const caveatComponents = [
  { name: 'enforcer', type: 'address' },
  { name: 'terms', type: 'bytes' },
  { name: 'args', type: 'bytes' },
] as const

const delegationComponents = [
  { name: 'delegate', type: 'address' },
  { name: 'delegator', type: 'address' },
  { name: 'authority', type: 'bytes32' },
  { name: 'caveats', type: 'tuple[]', components: caveatComponents },
  { name: 'salt', type: 'uint256' },
  { name: 'signature', type: 'bytes' },
] as const

export const delegationManagerAbi = [
  {
    type: 'function',
    name: 'redeemDelegations',
    stateMutability: 'nonpayable',
    inputs: [
      { name: '_permissionContexts', type: 'bytes[]' },
      { name: '_modes', type: 'bytes32[]' },
      { name: '_executionCallDatas', type: 'bytes[]' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'disableDelegation',
    stateMutability: 'nonpayable',
    inputs: [{ name: '_delegation', type: 'tuple', components: delegationComponents }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'disabledDelegations',
    stateMutability: 'view',
    inputs: [{ name: 'delegationHash', type: 'bytes32' }],
    outputs: [{ type: 'bool' }],
  },
  { type: 'error', name: 'CannotUseADisabledDelegation', inputs: [] },
  { type: 'error', name: 'InvalidDelegate', inputs: [] },
  { type: 'error', name: 'InvalidAuthority', inputs: [] },
  { type: 'error', name: 'InvalidEOASignature', inputs: [] },
  { type: 'error', name: 'InvalidERC1271Signature', inputs: [] },
  { type: 'error', name: 'AlreadyDisabled', inputs: [] },
  { type: 'error', name: 'BatchDataLengthMismatch', inputs: [] },
] as const

const periodEnforcerAbi = [
  {
    type: 'function',
    name: 'getAvailableAmount',
    stateMutability: 'view',
    inputs: [
      { name: '_delegationHash', type: 'bytes32' },
      { name: '_delegationManager', type: 'address' },
      { name: '_terms', type: 'bytes' },
    ],
    outputs: [
      { name: 'availableAmount_', type: 'uint256' },
      { name: 'isNewPeriod_', type: 'bool' },
      { name: 'currentPeriod_', type: 'uint256' },
    ],
  },
] as const

const permissionContextParams = [{ type: 'tuple[]', components: delegationComponents }] as const

const caveatGroupsParams = [
  {
    type: 'tuple[]',
    components: [{ name: 'caveats', type: 'tuple[]', components: caveatComponents }],
  },
] as const

const selectedGroupParams = [
  {
    type: 'tuple',
    components: [
      { name: 'groupIndex', type: 'uint256' },
      { name: 'caveatArgs', type: 'bytes[]' },
    ],
  },
] as const

const delegationTypes = {
  Delegation: [
    { name: 'delegate', type: 'address' },
    { name: 'delegator', type: 'address' },
    { name: 'authority', type: 'bytes32' },
    { name: 'caveats', type: 'Caveat[]' },
    { name: 'salt', type: 'uint256' },
  ],
  Caveat: [
    { name: 'enforcer', type: 'address' },
    { name: 'terms', type: 'bytes' },
  ],
} as const

interface PermissionTerms {
  token: Address
  periodTerms: Hex
  expiry: number
  payees: Address[]
}

function permissionTerms(request: SessionPermissionRequest): PermissionTerms {
  const { permission, rules } = request
  if (permission.type !== 'erc20-token-periodic' || permission.isAdjustmentAllowed !== false) {
    throw new RangeError('only a fixed erc20-token-periodic permission is supported')
  }
  const expiry = rules.find((rule) => rule.type === 'expiry')
  const payees = rules.find((rule) => rule.type === 'payees')
  if (expiry?.type !== 'expiry' || payees?.type !== 'payees') {
    throw new RangeError('the request needs an expiry rule and a payees rule')
  }
  const { tokenAddress, periodAmount, periodDuration, startTime } = permission.data
  return {
    token: getAddress(tokenAddress),
    periodTerms: encodePacked(
      ['address', 'uint256', 'uint256', 'uint256'],
      [getAddress(tokenAddress), BigInt(periodAmount), BigInt(periodDuration), BigInt(startTime)],
    ),
    expiry: expiry.data.timestamp,
    payees: payees.data.addresses.map((payee) => getAddress(payee)),
  }
}

/**
 * The root caveats, in this order: the per-period tGBP cap (it also pins the call to
 * `tGBP.transfer`), one group per payee pinning `transfer`'s first argument, and the expiry.
 */
function rootCaveats(terms: PermissionTerms): Caveat[] {
  const groups = terms.payees.map((payee) => ({
    caveats: [
      caveat(
        DELEGATION_FRAMEWORK.enforcers.allowedCalldata,
        encodePacked(
          ['uint256', 'bytes32'],
          [4n, encodeAbiParameters([{ type: 'address' }], [payee])],
        ),
      ),
    ],
  }))
  return [
    caveat(DELEGATION_FRAMEWORK.enforcers.erc20PeriodTransfer, terms.periodTerms),
    caveat(
      DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper,
      encodeAbiParameters(caveatGroupsParams, [groups]),
    ),
    caveat(DELEGATION_FRAMEWORK.enforcers.timestamp, timestampTerms(terms.expiry)),
  ]
}

/** Reads the terms back from a root delegation the kit signed. */
function rootTerms(root: Delegation): PermissionTerms {
  const [period, payees, expiry] = root.caveats
  if (
    root.caveats.length !== 3 ||
    period?.enforcer !== DELEGATION_FRAMEWORK.enforcers.erc20PeriodTransfer ||
    payees?.enforcer !== DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper ||
    expiry?.enforcer !== DELEGATION_FRAMEWORK.enforcers.timestamp ||
    period.terms.length !== 2 + 116 * 2 ||
    expiry.terms.length !== 2 + 32 * 2
  ) {
    throw new Error('the session permission was not granted by grantSessionPermission')
  }
  return {
    token: getAddress(`0x${period.terms.slice(2, 42)}`),
    periodTerms: period.terms,
    expiry: Number(BigInt(`0x${expiry.terms.slice(34)}`)),
    payees: payeeList(payees.terms),
  }
}

function payeeList(groupTerms: Hex): Address[] {
  const [groups] = decodeAbiParameters(caveatGroupsParams, groupTerms)
  return groups.map(({ caveats }) => {
    const [only] = caveats
    if (
      only === undefined ||
      caveats.length !== 1 ||
      getAddress(only.enforcer) !== DELEGATION_FRAMEWORK.enforcers.allowedCalldata ||
      only.terms.length !== 2 + 64 * 2 ||
      BigInt(only.terms.slice(0, 66)) !== 4n
    ) {
      throw new Error('a payee group is not one pinned transfer recipient')
    }
    return getAddress(`0x${only.terms.slice(-40)}`)
  })
}

function payeeGroup(root: Delegation, payTo: Address): number | undefined {
  const index = rootTerms(root).payees.indexOf(getAddress(payTo))
  return index === -1 ? undefined : index
}

/** The chain with the root's payee caveat told which group the payment meets. */
function withPayeeArgs(chain: Delegation[], group: number): Delegation[] {
  const last = chain.length - 1
  return chain.map((delegation, index) =>
    index !== last
      ? delegation
      : {
          ...delegation,
          caveats: delegation.caveats.map((c) =>
            c.enforcer === DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper
              ? { ...c, args: payeeArgs(group) }
              : c,
          ),
        },
  )
}

/** The logical-OR caveat's args: which payee group to check, with no args for its one caveat. */
export function payeeArgs(group: number): Hex {
  return encodeAbiParameters(selectedGroupParams, [
    { groupIndex: BigInt(group), caveatArgs: ['0x'] },
  ])
}

function ownerDelegation(permission: SessionPermission): Delegation {
  const chain = decodePermissionContext(permission.context)
  return chain[chain.length - 1] as Delegation
}

/**
 * Signs a delegation under the Delegation Manager's EIP-712 domain. Low level: it checks nothing,
 * so the chain is the only judge of what it allows.
 */
export async function signDelegation(
  walletClient: WalletClient,
  chainId: number,
  unsigned: Omit<Delegation, 'signature'>,
): Promise<Delegation> {
  const account = walletClient.account
  if (!account) throw new Error('walletClient has no account; create it with `account`')
  const signature = await walletClient.signTypedData({
    account,
    domain: {
      name: 'DelegationManager',
      version: '1',
      chainId,
      verifyingContract: DELEGATION_FRAMEWORK.delegationManager,
    },
    types: delegationTypes,
    primaryType: 'Delegation',
    message: {
      ...unsigned,
      caveats: unsigned.caveats.map(({ enforcer, terms }) => ({ enforcer, terms })),
    },
  })
  return { ...unsigned, signature }
}

function caveat(enforcer: Address, terms: Hex): Caveat {
  return { enforcer, terms, args: '0x' }
}

function transferCalldata(payTo: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [payTo, amount] })
}

/** No lower bound, and an upper bound at `before`, which the chain checks as `now < before`. */
function timestampTerms(before: number): Hex {
  return encodePacked(['uint128', 'uint128'], [0n, BigInt(before)])
}

function randomSalt(): bigint {
  return bytesToBigInt(crypto.getRandomValues(new Uint8Array(32)))
}

function address(value: string, name: string): Address {
  if (!isAddress(value)) throw new RangeError(`${name} "${value}" is not an EVM address`)
  const checksummed = getAddress(value)
  if (BigInt(checksummed) === 0n) throw new RangeError(`${name} is the zero address`)
  return checksummed
}
