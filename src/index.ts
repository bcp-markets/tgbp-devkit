// Chain-agnostic entry point. EVM helpers live in `@bcptechnologies/tgbp-kit/evm` (needs viem),
// Solana helpers in `@bcptechnologies/tgbp-kit/solana` (needs @solana/kit and @solana-program/token),
// so an app pulls in only the chain library it uses.
export { formatAmount, parseAmount } from './amount.js'
export { isTgbpKitError, type TgbpErrorCode, TgbpKitError } from './errors.js'
export * from './registry/index.js'
export {
  type ReservesAttestation,
  TRUST_FEED_MANIFEST_URL,
  type TrustFeedContract,
  type TrustFeedManifest,
  type TrustFeedVerification,
  type VerifyTrustFeedOptions,
  verifyTrustFeed,
} from './trustFeed.js'
