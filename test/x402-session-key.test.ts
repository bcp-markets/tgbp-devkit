import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FacilitatorClient } from '@x402/core/server'
import { type FacilitatorEvmSigner, toFacilitatorEvmSigner } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/facilitator'
import express from 'express'
import { type Address, parseUnits, type WalletClient } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createTgbpFacilitator,
  type FacilitatorStorage,
  StoragePendingSettlements,
} from '../facilitator/worker/facilitator.js'
import { createSpendGuard, type SpendGuard } from '../src/agent/guard.js'
import type { SpendPolicy } from '../src/agent/policy.js'
import { isTgbpKitError } from '../src/errors.js'
import {
  decodePermissionContext,
  encodePermissionContext,
  grantSessionPermission,
  revokeSessionPermission,
  type SessionPermission,
  sessionPermissionRequest,
  signPaymentDelegation,
  upgradeToSmartAccount,
} from '../src/evm/delegation.js'
import type { EvmTokenDeployment } from '../src/registry/index.js'
import { createTgbpPaymentFetch } from '../src/x402/client.js'
import { tgbpPaymentMiddleware } from '../src/x402/server.js'
import { Erc7710FacilitatorScheme } from '../src/x402/session-key.js'
import { type SessionChain, startSessionChain } from './session-chain.js'
import { serve } from './x402-fakes.js'

const tgbp = (amount: string) => parseUnits(amount, 18)

function memoryStorage(): FacilitatorStorage {
  const map = new Map<string, unknown>()
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key, value) => void map.set(key, value),
    delete: async (key) => map.delete(key),
  }
}

/**
 * An agent pays an x402 seller in tGBP through its session key, end to end on a local chain
 * running the Delegation Framework code deployed on Base Sepolia: the seller offers the erc7710
 * method, the kit's facilitator redeems the delegation, and the owner's smart account pays.
 */
describe('x402 through a session key', () => {
  let chain: SessionChain
  let token: EvmTokenDeployment
  let permission: SessionPermission
  let seller: Awaited<ReturnType<typeof serve>>
  let dir: string
  let owner: Address
  let payee: Address
  let agentWallet: WalletClient
  let facilitator: ReturnType<typeof createTgbpFacilitator>
  let signer: FacilitatorEvmSigner

  const policy = (): SpendPolicy => ({
    version: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    mode: 'session-key',
    actions: ['x402'],
    chains: ['base-sepolia'],
    destinations: [payee],
    perTransferCap: '1',
    dailyCap: '5',
    redemptionApprovalAbove: '0',
    x402: {
      services: [{ match: seller.url, category: 'quotes' }],
      categoryBudgets: { quotes: '5' },
      paymentsPerMinute: 10,
    },
  })

  async function guard(): Promise<SpendGuard> {
    return createSpendGuard({
      policy: policy(),
      ledgerPath: join(dir, `${Math.random()}.jsonl`),
      approver: async () => true,
    })
  }

  beforeAll(async () => {
    chain = await startSessionChain()
    const ownerWallet = chain.wallet(1)
    agentWallet = chain.wallet(2)
    owner = ownerWallet.account?.address as Address
    payee = chain.wallet(4).account?.address as Address
    token = await chain.deployToken(owner, tgbp('100'))
    await upgradeToSmartAccount({ publicClient: chain.publicClient, walletClient: ownerWallet })
    const start = Number((await chain.publicClient.getBlock()).timestamp)
    permission = await grantSessionPermission({
      publicClient: chain.publicClient,
      walletClient: ownerWallet,
      request: sessionPermissionRequest({
        token,
        owner,
        agent: agentWallet.account?.address as Address,
        periodAmount: tgbp('0.12'),
        periodDuration: 86_400,
        startTime: start,
        expiry: start + 3600,
        payees: [payee],
      }),
    })

    const gas = chain.wallet(3)
    const gasAccount = gas.account as NonNullable<WalletClient['account']>
    signer = toFacilitatorEvmSigner({
      address: gasAccount.address,
      readContract: (args) => chain.publicClient.readContract(args as never),
      verifyTypedData: (args) => chain.publicClient.verifyTypedData(args as never),
      writeContract: (args) =>
        gas.writeContract({ ...args, account: gasAccount, chain: gas.chain } as never),
      sendTransaction: (args) =>
        gas.sendTransaction({ ...args, account: gasAccount, chain: gas.chain }),
      waitForTransactionReceipt: (args) => chain.publicClient.waitForTransactionReceipt(args),
      getCode: (args) => chain.publicClient.getCode(args),
    })
    facilitator = createTgbpFacilitator(
      signer,
      token,
      new StoragePendingSettlements(memoryStorage()),
    )
    const app = express()
    app.use(
      tgbpPaymentMiddleware({
        routes: { 'GET /quote': { pence: 5, payTo: payee } },
        token,
        // The middleware's client reads /supported asynchronously; the in-process facilitator answers at once.
        facilitator: {
          verify: (payload, requirements) => facilitator.verify(payload, requirements),
          settle: (payload, requirements) => facilitator.settle(payload, requirements),
          getSupported: async () =>
            facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient['getSupported']>>,
        },
        sessionKeys: true,
      }),
    )
    app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
    seller = await serve(app)
    dir = await mkdtemp(join(tmpdir(), 'tgbp-session-'))
  })

  afterAll(async () => {
    await seller?.close()
    if (dir) await rm(dir, { recursive: true, force: true })
    chain?.stop()
  })

  async function pay(spendGuard: SpendGuard) {
    const fetchPaid = createTgbpPaymentFetch({
      publicClient: chain.publicClient,
      walletClient: agentWallet,
      maxPencePerRequest: 10,
      token,
      guard: spendGuard,
      sessionPermission: permission,
    })
    return fetchPaid(`${seller.url}/quote`, undefined, { reason: 'price check' })
  }

  it('pays the seller from the owner smart account, and the chain caps the period', async () => {
    const spendGuard = await guard()
    const before = await chain.balanceOf(token, owner)
    const paid = await pay(spendGuard)
    expect(paid.response.status).toBe(200)
    expect(await paid.response.json()).toEqual({ quote: 'paid' })
    expect(await chain.balanceOf(token, payee)).toBe(tgbp('0.05'))
    expect(await chain.balanceOf(token, owner)).toBe(before - tgbp('0.05'))

    await pay(spendGuard)
    // 10p of the 12p period cap is spent, so the kit refuses the third before it signs.
    const third = await pay(spendGuard).catch((error: unknown) => error)
    expect(isTgbpKitError(third) && third.code).toBe('SPEND_POLICY_DENIED')
    expect(String((third as Error).message)).toMatch(/left this period/)
  })

  it('needs a session-key policy for a session permission, and the reverse', async () => {
    const spendGuard = createSpendGuard({
      policy: { ...policy(), mode: 'local' },
      ledgerPath: join(dir, 'local.jsonl'),
    })
    expect(() =>
      createTgbpPaymentFetch({
        publicClient: chain.publicClient,
        walletClient: agentWallet,
        maxPencePerRequest: 10,
        token,
        guard: spendGuard,
        sessionPermission: permission,
      }),
    ).toThrow(/mode: 'session-key'/)
    expect(() =>
      createTgbpPaymentFetch({
        publicClient: chain.publicClient,
        walletClient: agentWallet,
        maxPencePerRequest: 10,
        token,
        guard: createSpendGuard({ policy: policy(), ledgerPath: join(dir, 'sk.jsonl') }),
      }),
    ).toThrow(/pass sessionPermission/)
    const sessionFetch = (changes: { token?: EvmTokenDeployment; from?: Address }) =>
      createTgbpPaymentFetch({
        publicClient: chain.publicClient,
        walletClient: agentWallet,
        maxPencePerRequest: 10,
        token: changes.token ?? token,
        guard: createSpendGuard({ policy: policy(), ledgerPath: join(dir, 'sk.jsonl') }),
        sessionPermission: { ...permission, from: changes.from ?? permission.from },
      })
    expect(() => sessionFetch({ token: { ...token, network: 'mainnet' } })).toThrow(/testnets only/)
    expect(() => sessionFetch({ from: payee })).toThrow(/not .*its grantor/)
  })

  /** An erc7710 payment for `amount` to the payee, as the facilitator receives it. */
  async function payment(
    amount: bigint,
    change: (payload: Record<string, unknown>) => void = () => {},
  ) {
    const requirements = {
      scheme: 'exact',
      network: 'eip155:84532' as const,
      asset: token.address,
      amount: amount.toString(),
      payTo: payee,
      maxTimeoutSeconds: 300,
      extra: { assetTransferMethod: 'erc7710' },
    }
    const payload: Record<string, unknown> = await signPaymentDelegation({
      walletClient: agentWallet,
      chainId: 84532,
      permission,
      payTo: payee,
      amount,
      validUntil: Math.floor(Date.now() / 1000) + 300,
    })
    change(payload)
    return { paymentPayload: { x402Version: 2, accepted: requirements, payload }, requirements }
  }

  it('facilitator: refuses a payment it cannot trust to run as simulated', async () => {
    const verify = async (paid: Awaited<ReturnType<typeof payment>>) =>
      facilitator.verify(paid.paymentPayload, paid.requirements)

    const manager = await verify(
      await payment(1n, (p) => {
        p.delegationManager = payee
      }),
    )
    expect(manager).toMatchObject({ isValid: false, invalidReason: 'invalid_erc7710_payment' })
    expect(manager.invalidMessage).toMatch(/delegation manager/)

    const foreign = await verify(
      await payment(1n, (p) => {
        const chainOf = decodePermissionContext(p.permissionContext as `0x${string}`)
        const [leaf] = chainOf
        if (leaf) leaf.caveats.push({ enforcer: payee, terms: '0x', args: '0x' })
        p.permissionContext = encodePermissionContext(chainOf)
      }),
    )
    expect(foreign.invalidMessage).toMatch(/not a Delegation Framework enforcer/)

    const reusable = await verify(
      await payment(1n, (p) => {
        const chainOf = decodePermissionContext(p.permissionContext as `0x${string}`)
        const [leaf] = chainOf
        if (leaf)
          leaf.caveats = leaf.caveats.filter(
            (c) => !c.terms.endsWith('01') || c.terms.length !== 66,
          )
        p.permissionContext = encodePermissionContext(chainOf)
      }),
    )
    expect(reusable.invalidMessage).toMatch(/not limited to one call/)

    const delegator = await verify(
      await payment(1n, (p) => {
        p.delegator = payee
      }),
    )
    expect(delegator.invalidMessage).toMatch(/root of the chain/)

    const over = await verify(await payment(tgbp('1')))
    expect(over).toMatchObject({ isValid: false, invalidReason: 'erc7710_redeem_refused' })
    expect(over.invalidMessage).toMatch(/transfer-amount-exceeded/)

    const paid = await payment(1n)
    const otherToken = await facilitator.verify(paid.paymentPayload, {
      ...paid.requirements,
      asset: payee,
    })
    expect(otherToken.invalidMessage).toMatch(/settles .* only/)
    for (const amount of ['0', '1.5', '']) {
      const odd = await facilitator.verify(paid.paymentPayload, { ...paid.requirements, amount })
      expect(odd.invalidMessage).toMatch(/whole number of base units above zero/)
    }

    const fine = await verify(await payment(1n))
    expect(fine).toEqual({ isValid: true, payer: owner })
  })

  it('facilitator: a redemption it broadcast but could not confirm settles on the retry', async () => {
    let timeouts = 1
    const flaky: FacilitatorEvmSigner = {
      ...signer,
      waitForTransactionReceipt: async (args) => {
        if (timeouts-- > 0) throw new Error('timed out waiting for the receipt')
        return signer.waitForTransactionReceipt(args)
      },
    }
    const scheme = new Erc7710FacilitatorScheme(
      flaky,
      new ExactEvmScheme(flaky),
      token.address,
      new StoragePendingSettlements(memoryStorage()),
    )
    const paid = await payment(1n)
    const before = await chain.balanceOf(token, payee)
    const first = await scheme.settle(paid.paymentPayload, paid.requirements)
    expect(first).toMatchObject({ success: false, errorReason: 'settlement_pending' })
    expect(first.transaction).toMatch(/^0x[0-9a-f]{64}$/)
    const retry = await scheme.settle(paid.paymentPayload, paid.requirements)
    expect(retry).toMatchObject({ success: true, transaction: first.transaction, payer: owner })
    expect(await chain.balanceOf(token, payee)).toBe(before + 1n)
  })

  it('refuses to pay once the owner revokes the permission', async () => {
    await revokeSessionPermission({
      publicClient: chain.publicClient,
      walletClient: chain.wallet(1),
      permission,
    })
    const refused = await pay(await guard()).catch((error: unknown) => error)
    expect(isTgbpKitError(refused) && refused.code).toBe('SPEND_POLICY_DENIED')
    expect(String((refused as Error).message)).toMatch(/revoked/)
  })
})
