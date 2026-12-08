import { type Address, encodeFunctionData, erc20Abi, type Hex, parseUnits } from 'viem'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  ANY_DELEGATE,
  DELEGATION_FRAMEWORK,
  type Delegation,
  decodePermissionContext,
  delegationHash,
  encodePermissionContext,
  grantSessionPermission,
  MAX_SESSION_PAYEES,
  payeeArgs,
  readSessionPermission,
  redeemTransferCall,
  revokeSessionPermission,
  type SessionPermission,
  sessionPermissionRequest,
  signPaymentDelegation,
  upgradeToSmartAccount,
} from '../src/evm/delegation.js'
import type { EvmTokenDeployment } from '../src/registry/index.js'
import { ERC7710_SETTLE_GAS } from '../src/x402/session-key.js'
import { type SessionChain, startSessionChain } from './session-chain.js'

const tgbp = (amount: string) => parseUnits(amount, 18)
const DAY = 86_400

/**
 * The design spike for paying x402 through a session key: the owner's EOA becomes an EIP-7702
 * smart account, grants the agent's key a capped delegation, and every payment is a one-use
 * delegation from the agent that the facilitator redeems. These run the Delegation Framework
 * code deployed on Base Sepolia, copied onto a local chain with Base Sepolia's chain id.
 */
describe('session keys on the Delegation Framework', () => {
  let chain: SessionChain
  let token: EvmTokenDeployment
  const owner = () => chain.wallet(1)
  const agent = () => chain.wallet(2)
  const facilitator = () => chain.wallet(3)
  const address = (index: number) => chain.wallet(index).account?.address as Address
  let payee: Address
  let stranger: Address

  beforeAll(async () => {
    chain = await startSessionChain()
    payee = address(4)
    stranger = address(5)
    await upgradeToSmartAccount({ publicClient: chain.publicClient, walletClient: owner() })
  })

  afterAll(() => chain?.stop())

  beforeEach(async () => {
    token = await chain.deployToken(address(1), tgbp('100'))
  })

  async function now(): Promise<number> {
    return Number((await chain.publicClient.getBlock()).timestamp)
  }

  async function grant(overrides: { expiry?: number; payees?: Address[] } = {}) {
    const start = await now()
    const request = sessionPermissionRequest({
      token,
      owner: address(1),
      agent: address(2),
      periodAmount: tgbp('10'),
      periodDuration: DAY,
      startTime: start,
      expiry: overrides.expiry ?? start + 3600,
      payees: overrides.payees ?? [payee],
    })
    return grantSessionPermission({
      publicClient: chain.publicClient,
      walletClient: owner(),
      request,
    })
  }

  async function sign(permission: SessionPermission, payTo: Address, amount: bigint) {
    return signPaymentDelegation({
      walletClient: agent(),
      chainId: chain.publicClient.chain?.id as number,
      permission,
      payTo,
      amount,
      validUntil: (await now()) + 300,
    })
  }

  /** The facilitator's settlement: one `redeemDelegations` call, simulated first. */
  async function redeem(permissionContext: Hex, payTo: Address, amount: bigint) {
    const call = redeemTransferCall({ permissionContext, token: token.address, payTo, amount })
    const wallet = facilitator()
    const account = wallet.account as NonNullable<typeof wallet.account>
    await chain.publicClient.call({ account, ...call })
    const hash = await wallet.sendTransaction({ account, chain: wallet.chain, ...call })
    return chain.publicClient.waitForTransactionReceipt({ hash })
  }

  it('settles a payment to the last of the most payees inside the settlement gas cap', async () => {
    const others = Array.from(
      { length: MAX_SESSION_PAYEES - 1 },
      (_, i) => `0x${'ab'.repeat(19)}${i.toString(16).padStart(2, '0')}` as Address,
    )
    const permission = await grant({ payees: [...others, payee] })
    const paid = await sign(permission, payee, tgbp('0.01'))
    const receipt = await redeem(paid.permissionContext, payee, tgbp('0.01'))
    expect(receipt.status).toBe('success')
    // The facilitator's cap leaves room over the largest grant the kit makes.
    expect(receipt.gasUsed).toBeLessThan((ERC7710_SETTLE_GAS * 4n) / 5n)
    expect((paid.permissionContext.length - 2) / 2).toBeLessThan(16_384)
  })

  it('grants session keys on testnets only', () => {
    expect(() =>
      sessionPermissionRequest({
        token: { ...token, network: 'mainnet' },
        owner: address(1),
        agent: address(2),
        periodAmount: 1n,
        periodDuration: DAY,
        expiry: 2_000_000_000,
        payees: [payee],
      }),
    ).toThrow(/testnets only/)
    expect(() =>
      sessionPermissionRequest({
        token,
        owner: address(1),
        agent: address(2),
        periodAmount: 1n,
        periodDuration: DAY,
        expiry: 2_000_000_000,
        payees: [payee, address(2)],
      }),
    ).toThrow(/agent key cannot be a payee/)
  })

  async function refused(permissionContext: Hex, payTo: Address, amount: bigint): Promise<string> {
    const call = redeemTransferCall({ permissionContext, token: token.address, payTo, amount })
    const account = facilitator().account as NonNullable<WalletClientAccount>
    const error = await chain.publicClient.call({ account, ...call }).then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error, 'the redemption should revert').toBeInstanceOf(Error)
    return String((error as Error).message)
  }

  it('makes the owner a smart account once, keeping its address', async () => {
    const code = await chain.publicClient.getCode({ address: address(1) })
    expect(code?.toLowerCase()).toBe(
      `0xef0100${DELEGATION_FRAMEWORK.statelessDeleGator.slice(2)}`.toLowerCase(),
    )
    const again = await upgradeToSmartAccount({
      publicClient: chain.publicClient,
      walletClient: owner(),
    })
    expect(again).toEqual({ account: address(1) })
  })

  it('grants an ERC-7715 permission whose context the chain accepts, and pays through it', async () => {
    const permission = await grant()
    expect(permission.permission.type).toBe('erc20-token-periodic')
    expect(permission.delegationManager).toBe(DELEGATION_FRAMEWORK.delegationManager)
    const payment = await sign(permission, payee, tgbp('4'))
    expect(payment.delegator).toBe(address(1))

    const receipt = await redeem(payment.permissionContext, payee, tgbp('4'))
    expect(receipt.status).toBe('success')
    expect(await chain.balanceOf(token, payee)).toBe(tgbp('4'))
    expect(await chain.balanceOf(token, address(1))).toBe(tgbp('96'))

    const state = await readSessionPermission(chain.publicClient, token, permission)
    expect(state).toMatchObject({ available: tgbp('6'), revoked: false, payees: [payee] })
  })

  it('refuses on chain a payment over the period cap, and allows it in the next period', async () => {
    const permission = await grant({ expiry: (await now()) + 3 * DAY })
    await redeem((await sign(permission, payee, tgbp('7'))).permissionContext, payee, tgbp('7'))
    const over = await sign(permission, payee, tgbp('4'))
    expect(await refused(over.permissionContext, payee, tgbp('4'))).toMatch(
      'ERC20PeriodTransferEnforcer:transfer-amount-exceeded',
    )
    await chain.advance(DAY)
    const next = await sign(permission, payee, tgbp('4'))
    expect((await redeem(next.permissionContext, payee, tgbp('4'))).status).toBe('success')
  })

  it('refuses on chain a payment to a payee not on the list, even one the agent key signs', async () => {
    const permission = await grant()
    // A stolen agent key is not bound by the kit, so sign the stranger's payment by hand.
    const forged = await forgePayment(permission, stranger, tgbp('1'))
    expect(await refused(forged, stranger, tgbp('1'))).toMatch(
      'AllowedCalldataEnforcer:invalid-calldata',
    )
    expect(await chain.balanceOf(token, stranger)).toBe(0n)
  })

  it('refuses on chain a payment after the expiry', async () => {
    const permission = await grant({ expiry: (await now()) + 60 })
    const payment = await sign(permission, payee, tgbp('1'))
    await chain.advance(120)
    expect(await refused(payment.permissionContext, payee, tgbp('1'))).toMatch(
      'TimestampEnforcer:expired-delegation',
    )
  })

  it('refuses the next payment once the owner revokes the permission', async () => {
    const permission = await grant()
    await redeem((await sign(permission, payee, tgbp('1'))).permissionContext, payee, tgbp('1'))
    const { receipt } = await revokeSessionPermission({
      publicClient: chain.publicClient,
      walletClient: owner(),
      permission,
    })
    expect(receipt.status).toBe('success')
    const payment = await sign(permission, payee, tgbp('1'))
    expect(await refused(payment.permissionContext, payee, tgbp('1'))).toMatch(
      /CannotUseADisabledDelegation|0x05baa052/,
    )
    expect((await readSessionPermission(chain.publicClient, token, permission)).revoked).toBe(true)
  })

  it('settles one payment once: a replay of the same signature reverts', async () => {
    const permission = await grant()
    const payment = await sign(permission, payee, tgbp('1'))
    await redeem(payment.permissionContext, payee, tgbp('1'))
    expect(await refused(payment.permissionContext, payee, tgbp('1'))).toMatch(
      'LimitedCallsEnforcer:limit-exceeded',
    )
  })

  it('redeems only the signed transfer: another payee or amount reverts', async () => {
    const permission = await grant({ payees: [payee, stranger] })
    const payment = await sign(permission, payee, tgbp('1'))
    expect(await refused(payment.permissionContext, stranger, tgbp('1'))).toMatch(
      'ExactCalldataEnforcer:invalid-calldata',
    )
    expect(await refused(payment.permissionContext, payee, tgbp('2'))).toMatch(
      'ExactCalldataEnforcer:invalid-calldata',
    )
  })

  it('refuses to sign for a payee the permission does not list', async () => {
    const permission = await grant()
    await expect(sign(permission, stranger, tgbp('1'))).rejects.toThrow(/not a payee/)
  })

  it('checks the request terms', () => {
    const base = {
      token: { ...token, chainId: 84532 },
      owner: address(1),
      agent: address(2),
      periodAmount: 1n,
      periodDuration: DAY,
      startTime: 1_000,
      expiry: 2_000,
      payees: [payee],
    }
    expect(() => sessionPermissionRequest({ ...base, agent: address(1) })).toThrow(/agent key/)
    expect(() => sessionPermissionRequest({ ...base, periodAmount: 0n })).toThrow(/periodAmount/)
    expect(() => sessionPermissionRequest({ ...base, expiry: 1_000 })).toThrow(/expiry/)
    expect(() => sessionPermissionRequest({ ...base, payees: [] })).toThrow(/payees/)
    expect(() => sessionPermissionRequest({ ...base, payees: [payee, payee] })).toThrow(/repeat/)
    expect(() => sessionPermissionRequest({ ...base, payees: [address(1)] })).toThrow(/owner/)
    expect(sessionPermissionRequest(base)).toEqual({
      chainId: '0x14a34',
      from: address(1),
      to: address(2),
      permission: {
        type: 'erc20-token-periodic',
        isAdjustmentAllowed: false,
        data: {
          tokenAddress: token.address,
          periodAmount: '0x1',
          periodDuration: DAY,
          startTime: 1_000,
          justification: 'Pay x402 sellers in tGBP',
        },
      },
      rules: [
        { type: 'expiry', data: { timestamp: 2_000 } },
        { type: 'payees', data: { addresses: [payee] } },
      ],
    })
  })

  /**
   * What a thief holding the agent key could sign: a payment to `payTo`, bypassing the kit's
   * payee check, claiming the permission's first payee group.
   */
  async function forgePayment(permission: SessionPermission, payTo: Address, amount: bigint) {
    const [root] = decodePermissionContext(permission.context) as [Delegation]
    const wallet = agent()
    const account = wallet.account as NonNullable<WalletClientAccount>
    const caveats = [
      {
        enforcer: DELEGATION_FRAMEWORK.enforcers.exactCalldata,
        terms: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [payTo, amount],
        }),
        args: '0x' as Hex,
      },
    ]
    const unsigned = {
      delegate: ANY_DELEGATE,
      delegator: account.address,
      authority: delegationHash(root),
      caveats,
      salt: 1n,
    }
    const signature = await wallet.signTypedData({
      account,
      domain: {
        name: 'DelegationManager',
        version: '1',
        chainId: 84532,
        verifyingContract: DELEGATION_FRAMEWORK.delegationManager,
      },
      types: {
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
      },
      primaryType: 'Delegation',
      message: {
        ...unsigned,
        caveats: caveats.map(({ enforcer, terms }) => ({ enforcer, terms })),
      },
    })
    const rootWithArgs = {
      ...root,
      caveats: root.caveats.map((c) =>
        c.enforcer === DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper
          ? { ...c, args: payeeArgs(0) }
          : c,
      ),
    }
    return encodePermissionContext([{ ...unsigned, signature }, rootWithArgs])
  }
})

type WalletClientAccount = ReturnType<SessionChain['wallet']>['account']
