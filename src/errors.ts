/**
 * Every failure the kit can explain gets a code, so callers can branch on it
 * instead of parsing a revert string or a Solana program error number.
 */
export type TgbpErrorCode =
  /** The token contract is paused on this chain; no transfer can move. */
  | 'TOKEN_PAUSED'
  /** The sender or the recipient is banned (EVM) or has a frozen token account (Solana). */
  | 'ADDRESS_BANNED'
  /** The address is not valid on this chain, or the wallet is connected to a different chain. */
  | 'WRONG_CHAIN_ADDRESS'
  /** The sender holds less tGBP than the amount requested. */
  | 'INSUFFICIENT_BALANCE'
  /** The chain is not in the tGBP token registry. */
  | 'UNKNOWN_CHAIN'
  /**
   * The transfer was broadcast but its confirmation failed or timed out. `details` carries
   * `hash` (EVM) or `signature` (Solana): check that id on chain before retrying, because a
   * retry may pay twice.
   */
  | 'TRANSFER_UNCONFIRMED'
  /** The EVM transaction was mined but reverted. `details.hash` names it. */
  | 'TRANSFER_REVERTED'
  /** A watcher's stream ended or failed; restart it to keep receiving transfers. */
  | 'WATCHER_STOPPED'
  /**
   * The tGBP API answered with an error. `details` carries `status`, the API's own `apiCode`
   * and `requestId` (quote it to support), and `idempotencyKey` on a call that creates a
   * record. After a 5xx the call may have taken effect: retry only with that same key.
   */
  | 'API_ERROR'
  /**
   * The tGBP API gave no response, after every retry. The call may still have taken effect:
   * retry only with `details.idempotencyKey`, or read the record before sending anything new.
   */
  | 'API_UNREACHABLE'
  /**
   * The agent spend policy refused the action before anything was signed or sent.
   * `details.rule` names the policy field that refused it.
   */
  | 'SPEND_POLICY_DENIED'
  /**
   * The tGBP API says the agent's credential is revoked, expired or unknown, so the spend guard
   * refused the action before anything was signed or sent. `details.credentialId` names the
   * credential and `details.status` says which; a revocation carries `details.revokedAt`.
   */
  | 'AGENT_REVOKED'
  /**
   * An x402 server asked for payment, but offered no tGBP payment on the client's chain. When it
   * offered USDC the client would not pay, `details.usdcRefusedBecause` says why.
   */
  | 'PAYMENT_NOT_OFFERED'
  /** An x402 price is above the client's per-request limit, so the client did not pay. */
  | 'PAYMENT_OVER_LIMIT'
  /** The x402 server answered a signed payment with 402 again; `details.reason` says why. */
  | 'PAYMENT_REFUSED'
  /**
   * The client signed an x402 payment, but the server reported no matching settlement. The
   * payment may still settle until `details.deadline` (Unix seconds): check the payer's balance
   * before retrying, because a retry may pay twice. A payment the server reported pending carries
   * `details.transaction`, the hash the server named: check it on chain.
   */
  | 'PAYMENT_UNCONFIRMED'
  /**
   * The x402 server reports that this payment already settled and bought a response, which this
   * call did not receive. Check the payer's balance, and do not pay for the same request again
   * while it shows the payment.
   */
  | 'PAYMENT_ALREADY_SETTLED'
  /**
   * An x402 seller priced in USDC, and the swap of tGBP to USDC that pays it had not converted, or
   * its USDC had not reached the payer, when the seller's payment window closed, so the client
   * paid nothing. `details` carries `swapIntentId`, `depositTransaction` (the tGBP deposit, when
   * one was sent) and `status`; `converted` means the USDC had not arrived. USDC the swap still
   * delivers stays in the wallet, and the next USDC payment spends it first. A swap that ended
   * without converting, with no deposit sent, sets `status` to how it ended, and the next payment
   * swaps afresh. `statusError` says why the swap could not be read, and `cancelled` is set when
   * the caller cancelled the wait. A swap that never delivers, or cannot be read for good, stays
   * open until an operator closes it with `closeSwap`.
   */
  | 'SWAP_NOT_READY'
  /**
   * The swap of tGBP to USDC for an x402 seller priced in USDC failed. Either it could not be set
   * up: the swap API's quote, deposit session or swap intent was unusable, no tGBP was deposited,
   * and `details` carries the values refused, and `swapIntentId` once an intent was registered.
   * Or a swap ended without converting after its tGBP deposit was sent: `details` carries
   * `swapIntentId`, `depositTransaction` and `status`. The deposit may have arrived, so the swap
   * stays open, and no USDC payment swaps, until an operator checks its refund and closes it with
   * `closeSwap`. Nothing was paid.
   */
  | 'SWAP_FAILED'
  /**
   * The tGBP API screened the x402 payee at or above the spend policy's
   * `x402.payeeRiskThreshold`, so the client signed nothing. `details.screening` holds the verdict.
   */
  | 'PAYEE_HIGH_RISK'
  /**
   * The x402 payee could not be screened, and the spend policy does not set
   * `x402.allowUnscreenedPayee`, so the client signed nothing. `details.screening.error` says why.
   * An answer the kit cannot read, or one for another address or chain, refuses even when the
   * policy allows unscreened payees: `details.screening.unreadable` is then true.
   */
  | 'PAYEE_UNSCREENED'
  /**
   * The test tGBP faucet sent nothing. `details.reason` says why; a rate limit also carries
   * `details.retryAfterSeconds`.
   */
  | 'FAUCET_REFUSED'

export class TgbpKitError extends Error {
  readonly code: TgbpErrorCode
  readonly details: Readonly<Record<string, unknown>>

  constructor(
    code: TgbpErrorCode,
    message: string,
    options: { cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(message, { cause: options.cause })
    this.name = 'TgbpKitError'
    this.code = code
    this.details = options.details ?? {}
  }
}

export function isTgbpKitError(error: unknown, code?: TgbpErrorCode): error is TgbpKitError {
  return error instanceof TgbpKitError && (code === undefined || error.code === code)
}
