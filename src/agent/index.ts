// The Know Your Agent spend policy, and the agent actions it guards. The
// actions need viem; the MCP server in `@bcptechnologies/tgbp-kit/mcp` is built on them.
export { isTgbpKitError, type TgbpErrorCode, TgbpKitError } from '../errors.js'
export * from './actions.js'
export {
  AGENT_CREDENTIAL_EXTENSION,
  type AgentCredential,
  type AgentCredentialExtension,
  type CredentialStatus,
  CredentialStatusChecker,
  type CredentialWallet,
  decodeAgentCredential,
  type IssuerJwk,
  IssuerKeys,
  IssuerUnreachable,
  MAX_STATUS_CACHE_MS,
  MalformedCredential,
  namedWallet,
  RevocationList,
  verifyAgentCredential,
} from './credential.js'
export type { DecisionInputs } from './decision.js'
export * from './guard.js'
export {
  type LedgerCredential,
  type LedgerEntry,
  type LedgerRecord,
  type PayeeScreening,
  SpendLedger,
  utcDay,
} from './ledger.js'
export {
  MAX_MANDATE_LENGTH,
  MAX_MANDATES,
  type MandateRef,
  type MandateStage,
  type MandateType,
} from './mandates.js'
export {
  loadSpendPolicy,
  type MandateRules,
  PAYEE_RISK_THRESHOLDS,
  type PayeeRiskThreshold,
  parseSpendPolicy,
  SIGNING_MODES,
  type SigningMode,
  SPEND_ACTIONS,
  type SpendAction,
  type SpendPolicy,
  type X402Rules,
  type X402Service,
} from './policy.js'
export {
  type LedgerVerification,
  type OutcomeFields,
  type OutcomeRecord,
  RECEIPT_VERSION,
  type Receipt,
  type ReceiptAuthority,
  type ReceiptFields,
  ReceiptLedger,
  type ReceiptLedgerOptions,
  type ReceiptLedgerRecord,
  type ReceiptOutcome,
  type ReceiptRecord,
  type RulesRecord,
  receiptKeyId,
  spendPolicyHash,
  verifyLedger,
} from './receipts.js'
export {
  type Submission,
  type SubmissionEntry,
  SubmissionJournal,
  type SubmissionStage,
  type SubmissionTool,
} from './submissions.js'
