/**
 * The session-key pilot, end to end: the owner's account becomes a smart account, grants the
 * agent's key a capped session permission, and the agent pays an x402 seller through it. Then
 * four payments the permission does not cover go on chain anyway, without the kit's checks, and
 * each must revert: over the period cap, to a payee not on the list, after the expiry, and after
 * the owner revokes. `run.ts` runs it on Base Sepolia; the tests run it on a local chain.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FacilitatorClient } from '@x402/core/server'
import { toFacilitatorEvmSigner } from '@x402/evm'
import express from 'express'
import {
  type Address,
  BaseError,
  decodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  type Hash,
  type Hex,
  type PublicClient,
  parseUnits,
  type WalletClient,
} from 'viem'

import {
  createTgbpFacilitator,
  type FacilitatorStorage,
  StoragePendingSettlements,
} from '../../facilitator/worker/facilitator.js'
import { createSpendGuard } from '../../src/agent/guard.js'
import {
  ANY_DELEGATE,
  DELEGATION_FRAMEWORK,
  type Delegation,
  decodePermissionContext,
  delegationHash,
  delegationManagerAbi,
  encodePermissionContext,
  grantSessionPermission,
  payeeArgs,
  redeemTransferCall,
  revokeSessionPermission,
  type SessionPermission,
  sessionPermissionRequest,
  signDelegation,
  signPaymentDelegation,
  upgradeToSmartAccount,
} from '../../src/evm/delegation.js'
import type { EvmTokenDeployment } from '../../src/registry/index.js'
import { createTgbpPaymentFetch } from '../../src/x402/client.js'
import { tgbpPaymentMiddleware } from '../../src/x402/server.js'
import { ERC7710_SETTLE_GAS } from '../../src/x402/session-key.js'

export interface PilotOptions {
  publicClient: PublicClient
  /** The owner's key, which becomes the smart account and pays. Needs ETH for two transactions and 0.10 tGBP. */
  owner: WalletClient
  /** The agent's session key. Needs nothing. */
  agent: WalletClient
  /** The facilitator's gas key. Needs ETH for five redemptions. */
  gas: WalletClient
  token: EvmTokenDeployment
  /** The seller's payee, the one address the permission lists. */
  payee: Address
  /** Waits until the chain's clock passes `timestamp`. */
  waitUntil: (timestamp: number) => Promise<void>
  log: (line: string) => void
}

const tgbp = (amount: string) => parseUnits(amount, 18)
const PRICE_PENCE = 5

/** Runs the pilot. Resolves when every check passes, and throws at the first that fails. */
export async function runPilot(options: PilotOptions): Promise<void> {
  const { publicClient, owner, agent, gas, token, payee, log } = options
  const ownerAddress = accountOf(owner)
  const agentAddress = accountOf(agent)
  const gasAddress = accountOf(gas)
  const tx = (hash: Hash) => `${token.explorerUrl}/tx/${hash}`
  const chainId = token.chainId
  const now = async () => Number((await publicClient.getBlock()).timestamp)

  log(`chain ${token.chain} (${chainId}), tGBP ${token.address}`)
  log(
    `owner ${ownerAddress}, agent ${agentAddress}, facilitator gas key ${gasAddress}, payee ${payee}`,
  )
  log(
    `Delegation Framework v${DELEGATION_FRAMEWORK.version}, manager ${DELEGATION_FRAMEWORK.delegationManager}`,
  )

  const upgrade = await upgradeToSmartAccount({ publicClient, walletClient: owner })
  log(
    upgrade.hash
      ? `PASS setup: owner is an EIP-7702 smart account, tx ${tx(upgrade.hash)}`
      : 'PASS setup: owner was already an EIP-7702 smart account',
  )

  const grant = async (expiry: number) =>
    grantSessionPermission({
      publicClient,
      walletClient: owner,
      request: sessionPermissionRequest({
        token,
        owner: ownerAddress,
        agent: agentAddress,
        periodAmount: tgbp('0.10'),
        periodDuration: 86_400,
        startTime: (await now()) - 1,
        expiry,
        payees: [payee],
      }),
    })
  const permission = await grant((await now()) + 3600)
  log(
    `PASS grant: ERC-7715 erc20-token-periodic, 0.10 tGBP a day, payees [${payee}], expiry ${expiryOf(permission)}; delegation ${rootHash(permission)} (signed off chain; the chain checks it at each redemption)`,
  )

  // The agent pays an x402 seller inside the limits.
  const settled = await payThroughSeller(options, permission)
  log(
    `PASS pay: x402 seller paid ${PRICE_PENCE}p in tGBP through the session key, tx ${tx(settled)}`,
  )

  // Each payment below skips the kit's checks and goes on chain, where it must revert.
  const redeemOnChain = async (context: Hex, payTo: Address, amount: bigint, expected: string) => {
    const call = redeemTransferCall({
      permissionContext: context,
      token: token.address,
      payTo,
      amount,
    })
    const reason = await publicClient.call({ account: gasAddress, ...call }).then(
      () => 'none: the simulation passed',
      (error: unknown) => revertReason(error),
    )
    // Broadcast only a payment the chain is about to refuse for the expected reason.
    if (!reason.includes(expected)) {
      throw new Error(`FAIL: expected a revert with ${expected}, simulated ${reason}`)
    }
    const hash = await gas.sendTransaction({
      account: gas.account as NonNullable<WalletClient['account']>,
      chain: gas.chain,
      ...call,
      gas: ERC7710_SETTLE_GAS,
    })
    const receipt = await publicClient.waitForTransactionReceipt({ hash })
    // A revert that used all its gas ran out of it, which is not the refusal simulated.
    if (receipt.status !== 'reverted' || receipt.gasUsed >= ERC7710_SETTLE_GAS) {
      throw new Error(
        `FAIL: expected a revert with ${expected}, got ${receipt.status} using ${receipt.gasUsed} gas, tx ${tx(hash)}`,
      )
    }
    return `reverted with ${expected}, tx ${tx(hash)}`
  }
  const signed = async (grantOf: SessionPermission, amount: bigint, validUntil?: number) =>
    (
      await signPaymentDelegation({
        walletClient: agent,
        chainId,
        permission: grantOf,
        payTo: payee,
        amount,
        validUntil: validUntil ?? (await now()) + 600,
      })
    ).permissionContext

  log(
    `PASS over the cap: ${await redeemOnChain(await signed(permission, tgbp('0.06')), payee, tgbp('0.06'), 'ERC20PeriodTransferEnforcer:transfer-amount-exceeded')}`,
  )
  log(
    `PASS payee not on the list: ${await redeemOnChain(await forgePayment(agent, chainId, permission, gasAddress, tgbp('0.01')), gasAddress, tgbp('0.01'), 'AllowedCalldataEnforcer:invalid-calldata')}`,
  )

  const shortLived = await grant((await now()) + 30)
  // The payment outlives the grant, so only the grant's expiry can refuse it.
  const late = await signed(shortLived, tgbp('0.01'), expiryOf(shortLived) + 86_400)
  await options.waitUntil(expiryOf(shortLived))
  log(
    `PASS after the expiry: ${await redeemOnChain(late, payee, tgbp('0.01'), 'TimestampEnforcer:expired-delegation')}`,
  )

  const revoked = await revokeSessionPermission({ publicClient, walletClient: owner, permission })
  log(`PASS revoke: owner disabled the delegation, tx ${tx(revoked.hash)}`)
  log(
    `PASS after the revoke: ${await redeemOnChain(await signed(permission, tgbp('0.01')), payee, tgbp('0.01'), 'CannotUseADisabledDelegation')}`,
  )
  log('ALL PASS')
}

/** Serves a paid route on a local port, with a facilitator holding the gas key, and pays it once. */
async function payThroughSeller(
  { publicClient, agent, gas, token, payee }: PilotOptions,
  permission: SessionPermission,
): Promise<Hash> {
  const gasAccount = gas.account as NonNullable<WalletClient['account']>
  const signer = toFacilitatorEvmSigner({
    address: gasAccount.address,
    readContract: (args) => publicClient.readContract(args as never),
    verifyTypedData: (args) => publicClient.verifyTypedData(args as never),
    writeContract: (args) =>
      gas.writeContract({ ...args, account: gasAccount, chain: gas.chain } as never),
    sendTransaction: (args) =>
      gas.sendTransaction({ ...args, account: gasAccount, chain: gas.chain }),
    waitForTransactionReceipt: (args) => publicClient.waitForTransactionReceipt(args),
    getCode: (args) => publicClient.getCode(args),
  })
  const facilitator = createTgbpFacilitator(signer, token, new StoragePendingSettlements(memory()))
  const client: FacilitatorClient = {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => facilitator.settle(payload, requirements),
    getSupported: async () =>
      facilitator.getSupported() as Awaited<ReturnType<FacilitatorClient['getSupported']>>,
  }
  const app = express()
  app.use(
    tgbpPaymentMiddleware({
      routes: { 'GET /quote': { pence: PRICE_PENCE, payTo: payee } },
      token,
      facilitator: client,
      sessionKeys: true,
    }),
  )
  app.get('/quote', (_req, res) => res.json({ quote: 'paid' }))
  const dir = await mkdtemp(join(tmpdir(), 'tgbp-session-pilot-'))
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}`
    const guard = createSpendGuard({
      policy: {
        version: 1,
        expiresAt: '2099-01-01T00:00:00Z',
        mode: 'session-key',
        actions: ['x402'],
        chains: [token.chain],
        destinations: [payee],
        perTransferCap: '0.10',
        dailyCap: '0.10',
        redemptionApprovalAbove: '0',
        x402: {
          services: [{ match: url, category: 'pilot' }],
          categoryBudgets: { pilot: '0.10' },
          paymentsPerMinute: 5,
        },
      },
      ledgerPath: join(dir, 'ledger.jsonl'),
      approver: async () => true,
    })
    const pay = createTgbpPaymentFetch({
      publicClient,
      walletClient: agent,
      maxPencePerRequest: PRICE_PENCE,
      token,
      guard,
      sessionPermission: permission,
    })
    const paid = await pay(`${url}/quote`, undefined, { reason: 'session-key pilot' })
    const transaction = paid.settlement?.transaction
    if (paid.response.status !== 200 || !transaction) {
      throw new Error(`FAIL pay: status ${paid.response.status}, no settlement transaction`)
    }
    return transaction as Hash
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * What a thief holding the agent key could sign: a payment to `payTo`, past the kit's payee
 * check, claiming the permission's first payee group.
 */
async function forgePayment(
  agent: WalletClient,
  chainId: number,
  permission: SessionPermission,
  payTo: Address,
  amount: bigint,
): Promise<Hex> {
  const [root] = decodePermissionContext(permission.context) as [Delegation]
  const leaf = await signDelegation(agent, chainId, {
    delegate: ANY_DELEGATE,
    delegator: accountOf(agent),
    authority: delegationHash(root),
    caveats: [
      {
        enforcer: DELEGATION_FRAMEWORK.enforcers.exactCalldata,
        terms: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [payTo, amount],
        }),
        args: '0x',
      },
    ],
    salt: BigInt(Date.now()),
  })
  const claimed = {
    ...root,
    caveats: root.caveats.map((c) =>
      c.enforcer === DELEGATION_FRAMEWORK.enforcers.logicalOrWrapper
        ? { ...c, args: payeeArgs(0) }
        : c,
    ),
  }
  return encodePermissionContext([leaf, claimed])
}

function rootHash(permission: SessionPermission): Hash {
  const chain = decodePermissionContext(permission.context)
  return delegationHash(chain[chain.length - 1] as Delegation)
}

function expiryOf(permission: SessionPermission): number {
  const rule = permission.rules.find((r) => r.type === 'expiry')
  if (rule?.type !== 'expiry') throw new Error('the permission has no expiry rule')
  return rule.data.timestamp
}

function accountOf(wallet: WalletClient): Address {
  const address = wallet.account?.address
  if (!address) throw new Error('a wallet has no account')
  return address
}

/** The revert's message, with a Delegation Manager custom error decoded by name. */
function revertReason(error: unknown): string {
  if (!(error instanceof BaseError)) return String(error)
  const raw = error.walk((e) => typeof (e as { data?: unknown }).data === 'string') as {
    data?: Hex
  } | null
  let name = ''
  try {
    if (raw?.data) name = decodeErrorResult({ abi: delegationManagerAbi, data: raw.data }).errorName
  } catch {
    // Not one of the manager's errors: the message carries the enforcer's reason string.
  }
  return [name, error.shortMessage, error.details].join(' ')
}

function memory(): FacilitatorStorage {
  const map = new Map<string, unknown>()
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key, value) => void map.set(key, value),
    delete: async (key) => map.delete(key),
  }
}
