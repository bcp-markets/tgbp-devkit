import {
  type EvmTokenDeployment,
  getEvmToken,
  getSolanaToken,
  type SolanaTokenDeployment,
  type TokenDeployment,
} from '../registry/index.js'

/** tGBP on Base Sepolia, the default chain of the x402 helpers. */
export const TGBP_BASE_SEPOLIA: EvmTokenDeployment = getEvmToken('base-sepolia')

/** tGBP on Solana devnet, the SPL mint the x402 helpers use on Solana. */
export const TGBP_SOLANA_DEVNET: SolanaTokenDeployment = getSolanaToken('solana-devnet')

/**
 * tGBP's EIP-712 domain for EIP-2612 permits, as the token's `eip712Domain()`
 * returns it on Base Sepolia.
 */
export const TGBP_EIP712_DOMAIN = { name: 'tGBP', version: '1' } as const

/**
 * The public x402 facilitator. Its `/supported` list includes the exact
 * scheme on Base Sepolia with the `eip2612GasSponsoring` extension, and on
 * Solana devnet with a fee payer.
 */
export const X402_ORG_FACILITATOR_URL = 'https://x402.org/facilitator'

/**
 * The longest a signed payment may stay valid. The server sets the window
 * (`maxTimeoutSeconds`); the server helper refuses a longer one, and the
 * client refuses to sign one, so a signature cannot settle days later.
 */
export const MAX_PAYMENT_WINDOW_SECONDS = 600

/** The `errorReason` for a settlement submitted but not yet confirmed. */
export const SETTLEMENT_PENDING = 'settlement_pending'

/** The `errorReason` for a payment that has already bought a response. */
export const PAYMENT_ALREADY_SETTLED = 'payment_already_settled'

/** How long a buyer waits before it retries a pending payment, in seconds. */
export const SETTLEMENT_RETRY_AFTER_SECONDS = 2

/** x402's Solana facilitator answers this when sending the transaction throws, naming no transaction. */
export const SOLANA_SEND_FAILED = 'invalid_exact_svm_transaction_failed'

/**
 * USDC on Base mainnet, the one chain where the x402 client swaps tGBP to pay a seller that
 * prices in USDC: the swap service carries a $5,000 minimum on a same-chain swap anywhere else.
 */
export const USDC_BASE = {
  chainId: 8453,
  address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  decimals: 6,
  /** The swap API's id for the chain. */
  swapChainId: 'base',
  /** USDC's EIP-712 domain, which an EIP-3009 transfer authorization is signed under. */
  eip712Domain: { name: 'USD Coin', version: '2' },
} as const

/** CAIP-2 references of the Solana clusters: the first 32 characters of each genesis hash. */
const SOLANA_GENESIS = {
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
} as const

/**
 * The x402 (CAIP-2) network id for a token's chain: `eip155:84532` on Base
 * Sepolia, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` on Solana devnet.
 */
export function x402Network(token: EvmTokenDeployment): `eip155:${number}`
export function x402Network(token: SolanaTokenDeployment): `solana:${string}`
export function x402Network(token: TokenDeployment): `eip155:${number}` | `solana:${string}`
export function x402Network(token: TokenDeployment): `eip155:${number}` | `solana:${string}` {
  if (token.family === 'evm') return `eip155:${token.chainId}`
  const genesis = SOLANA_GENESIS[token.cluster]
  if (genesis === undefined) throw new RangeError(`no x402 network for Solana ${token.cluster}`)
  return `solana:${genesis}`
}

/**
 * Converts whole pence to tGBP base units. 1p is 10^(decimals - 2) base
 * units, so 5p is 5 * 10^16 on an 18-decimal chain and 5 * 10^7 on Solana.
 */
export function penceToBaseUnits(pence: number | bigint, token: TokenDeployment): bigint {
  if (token.decimals < 2) {
    throw new RangeError(`tGBP on ${token.chain} has ${token.decimals} decimals; pence need 2`)
  }
  if (typeof pence === 'number' && !Number.isSafeInteger(pence)) {
    throw new RangeError(`pence must be a whole number, got ${pence}`)
  }
  const amount = BigInt(pence)
  if (amount <= 0n) throw new RangeError('pence must be greater than zero')
  return amount * 10n ** BigInt(token.decimals - 2)
}
