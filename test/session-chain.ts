import {
  type Address,
  type Chain,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  type TestClient,
  type WalletClient,
} from 'viem'
import { mnemonicToAccount } from 'viem/accounts'

import type { EvmTokenDeployment } from '../src/registry/index.js'
import { TGBP_BASE_SEPOLIA } from '../src/x402/token.js'
import { startAnvil } from './anvil.js'
import { delegationFrameworkCode } from './fixtures/delegation-framework.js'
import { mockTgbpAbi, mockTgbpBytecode } from './fixtures/mock-tgbp.js'

/** anvil's public development mnemonic: its keys hold nothing outside a local node. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk'

/** Base Sepolia's chain id, so the copied Delegation Framework code sees the chain it was built for. */
export const sessionChain: Chain = defineChain({
  id: 84532,
  name: 'Base Sepolia (anvil)',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
})

export interface SessionChain {
  stop: () => void
  url: string
  publicClient: PublicClient
  testClient: TestClient
  /** A local-key wallet for anvil account `index`, which anvil funds with ETH. */
  wallet: (index: number) => WalletClient
  /** Deploys a mock tGBP and mints `amount` to `to`. */
  deployToken: (to: Address, amount: bigint) => Promise<EvmTokenDeployment>
  balanceOf: (token: EvmTokenDeployment, owner: Address) => Promise<bigint>
  /** Moves the chain's clock forward and mines a block. */
  advance: (seconds: number) => Promise<void>
}

/**
 * An anvil node on Base Sepolia's chain id with the Delegation Framework v1.3.0 runtime code,
 * copied from Base Sepolia, at its deployed addresses.
 */
export async function startSessionChain(): Promise<SessionChain> {
  const anvil = await startAnvil({ chainId: sessionChain.id })
  const transport = http(anvil.url)
  const publicClient = createPublicClient({ chain: sessionChain, transport, pollingInterval: 100 })
  const testClient = createTestClient({ chain: sessionChain, transport, mode: 'anvil' })
  for (const { address, code } of Object.values(delegationFrameworkCode)) {
    await testClient.setCode({ address: address as Address, bytecode: code as Hex })
  }
  const wallet = (index: number) =>
    createWalletClient({
      chain: sessionChain,
      transport,
      account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }),
    })
  const deployer = wallet(9)
  const admin = deployer.account as NonNullable<WalletClient['account']>
  return {
    stop: anvil.stop,
    url: anvil.url,
    publicClient,
    testClient,
    wallet,
    async deployToken(to, amount) {
      const hash = await deployer.deployContract({
        abi: mockTgbpAbi,
        bytecode: mockTgbpBytecode,
        account: admin,
        chain: sessionChain,
      })
      const { contractAddress } = await publicClient.waitForTransactionReceipt({ hash })
      if (!contractAddress) throw new Error('MockTgbp did not deploy')
      const mint = await deployer.writeContract({
        address: contractAddress,
        abi: mockTgbpAbi,
        functionName: 'mint',
        args: [to, amount],
        account: admin,
        chain: sessionChain,
      })
      await publicClient.waitForTransactionReceipt({ hash: mint })
      return { ...TGBP_BASE_SEPOLIA, address: getAddress(contractAddress) }
    },
    balanceOf: (token, owner) =>
      publicClient.readContract({
        address: token.address,
        abi: mockTgbpAbi,
        functionName: 'balanceOf',
        args: [owner],
      }),
    async advance(seconds) {
      await testClient.increaseTime({ seconds })
      await testClient.mine({ blocks: 1 })
    },
  }
}
