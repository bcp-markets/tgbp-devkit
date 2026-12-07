/**
 * Screens an x402 payee through the tGBP API before the client signs, and
 * decides whether the spend policy lets the payment go ahead.
 */
import type { PayeeScreening } from '../agent/ledger.js'
import {
  DEFAULT_PAYEE_RISK_THRESHOLD,
  PAYEE_RISK_THRESHOLDS,
  type PayeeRiskThreshold,
  type X402Rules,
} from '../agent/policy.js'
import type { ScreeningChain, TgbpClient } from '../api/client.js'
import { TgbpKitError } from '../errors.js'
import { TOKENS, type TokenDeployment } from '../registry/index.js'

/** The client the screen needs: any tGBP API client. */
export type PayeeScreener = Pick<TgbpClient, 'screenAddress'>

/** The API's chain name for each mainnet registry chain it screens. */
const SCREENING_CHAINS: Readonly<Record<string, ScreeningChain>> = {
  ethereum: 'ethereum',
  base: 'base',
  bsc: 'bsc',
  polygon: 'polygon',
  avax: 'avalanche',
  solana: 'solana',
  gnosis: 'gnosis',
  arbitrum: 'arbitrum',
  arc: 'arc',
}

const RISK = { low: 0, medium: 1, high: 2, ofac: 3 } as const

/**
 * The tGBP API's screen of `payTo` on `token`'s chain. The chain and whether it
 * is a testnet come from the registry entry for the chain the payment lands
 * on, `token.chainId` on EVM and `token.cluster` on Solana, never from the
 * token's own labels; a chain the registry does not know counts as a mainnet.
 * A testnet payee is not screened. A screen that could not run, from a
 * missing client to an error answer, is `unavailable`, never a clean verdict;
 * an answer the kit cannot read is `unavailable` and `unreadable`, unless its
 * verdict is `high` or `ofac`. It never throws.
 */
export async function screenPayee(
  api: PayeeScreener | undefined,
  token: TokenDeployment,
  payTo: string,
  rules: X402Rules | undefined,
): Promise<PayeeScreening> {
  // The chain id, or the Solana cluster, decides where the funds land, so it picks the entry.
  const known = (TOKENS as readonly TokenDeployment[]).find((t) =>
    token.family === 'evm'
      ? t.family === 'evm' && t.chainId === token.chainId
      : t.family === 'solana' && t.cluster === token.cluster,
  )
  if (known?.network === 'testnet') return { verdict: 'skipped', reason: 'testnet' }
  const allowed = rules?.allowUnscreenedPayee === true
  const chain =
    known && Object.hasOwn(SCREENING_CHAINS, known.chain)
      ? SCREENING_CHAINS[known.chain]
      : undefined
  if (chain === undefined) {
    return {
      verdict: 'unavailable',
      error: `the tGBP API does not screen ${token.family === 'evm' ? `chain id ${token.chainId}` : `Solana ${token.cluster}`}`,
      allowed,
    }
  }
  const unavailable = (error: string): PayeeScreening => ({
    verdict: 'unavailable',
    chain,
    error,
    allowed,
  })
  if (!api) return unavailable('no tGBP API client is configured to screen the payee')
  let data: unknown
  try {
    // One attempt: the screen runs inside the payment's time budget, and a cancel
    // stops the wait for it, not a retry loop behind it.
    data = (await api.screenAddress({ chain, address: payTo }, { retry: false })).data
  } catch (error) {
    // A 422 unsupported_network, a 429, a 5xx or no response: the payee is unscreened.
    return unavailable(clip(error instanceof Error ? error.message : String(error)))
  }
  const screen: Record<string, unknown> =
    typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
  const { verdict, riskScore, directHit, sanctionsDesignations, screenedAt, fromCache } = screen
  if (verdict === 'unavailable') return unavailable('the tGBP API could not screen the payee')
  const problem =
    typeof screen.chain !== 'string' ||
    typeof screen.address !== 'string' ||
    typeof verdict !== 'string' ||
    !Object.hasOwn(RISK, verdict) ||
    !(riskScore === null || (typeof riskScore === 'number' && Number.isFinite(riskScore))) ||
    typeof directHit !== 'boolean' ||
    !Array.isArray(sanctionsDesignations) ||
    sanctionsDesignations.some((item) => typeof item !== 'string') ||
    typeof screenedAt !== 'string' ||
    typeof fromCache !== 'boolean'
      ? 'the tGBP API answered with a screen the kit cannot read'
      : screen.chain !== chain || !sameAddress(token, screen.address, payTo)
        ? 'the tGBP API answered with a screen of another address or chain'
        : undefined
  const level = typeof verdict === 'string' ? verdict.toLowerCase() : undefined
  if (level === 'high' || level === 'ofac') {
    // A high or sanctioned verdict refuses, however the rest of the answer reads.
    return {
      verdict: level,
      chain,
      riskScore: typeof riskScore === 'number' && Number.isFinite(riskScore) ? riskScore : null,
      directHit: directHit === true,
      sanctionsDesignations: Array.isArray(sanctionsDesignations)
        ? sanctionsDesignations.filter((item): item is string => typeof item === 'string')
        : [],
      screenedAt: typeof screenedAt === 'string' ? screenedAt : '',
      fromCache: fromCache === true,
      ...(problem ? { error: problem } : {}),
    }
  }
  if (problem) {
    // A screen of another address or chain, or one the kit cannot read, must not clear
    // this payee, and the policy's allowUnscreenedPayee does not cover it.
    return { verdict: 'unavailable', chain, error: problem, allowed: false, unreadable: true }
  }
  return {
    verdict: verdict as keyof typeof RISK,
    chain,
    riskScore: riskScore as number | null,
    directHit: directHit as boolean,
    sanctionsDesignations: sanctionsDesignations as string[],
    screenedAt: screenedAt as string,
    fromCache: fromCache as boolean,
  }
}

/**
 * The refusal `screening` earns under the policy's x402 rules, or undefined
 * when the payment may go ahead. `details.rule` names the policy field.
 */
export function refusePayee(
  screening: PayeeScreening,
  rules: X402Rules | undefined,
  url: string,
  payTo: string,
): TgbpKitError | undefined {
  if (screening.verdict === 'skipped') return undefined
  if (screening.verdict === 'unavailable') {
    if (screening.unreadable) {
      return new TgbpKitError(
        'PAYEE_UNSCREENED',
        `${url} asks to pay ${payTo}, and ${screening.error}, which x402.allowUnscreenedPayee does not cover; nothing was signed`,
        { details: { url, payTo, rule: 'payeeRiskThreshold', screening } },
      )
    }
    if (screening.allowed) return undefined
    return new TgbpKitError(
      'PAYEE_UNSCREENED',
      `${url} asks to pay ${payTo}, which could not be screened (${screening.error}), and the spend policy does not set x402.allowUnscreenedPayee; nothing was signed`,
      { details: { url, payTo, rule: 'allowUnscreenedPayee', screening } },
    )
  }
  const threshold = riskThreshold(rules)
  if (RISK[screening.verdict] < RISK[threshold]) return undefined
  return new TgbpKitError(
    'PAYEE_HIGH_RISK',
    `${url} asks to pay ${payTo}, which the tGBP API screened as ${screening.verdict} risk, at or above the spend policy's payee risk threshold (${threshold}); nothing was signed`,
    { details: { url, payTo, rule: 'payeeRiskThreshold', threshold, screening } },
  )
}

/** The policy's threshold; one that is not a known threshold falls back to the stricter `medium`. */
function riskThreshold(rules: X402Rules | undefined): PayeeRiskThreshold {
  const given: unknown = rules?.payeeRiskThreshold
  if (given === undefined) return DEFAULT_PAYEE_RISK_THRESHOLD
  return (PAYEE_RISK_THRESHOLDS as readonly unknown[]).includes(given)
    ? (given as PayeeRiskThreshold)
    : 'medium'
}

/** EVM addresses compare without case; base58 Solana addresses are case-sensitive. */
function sameAddress(token: TokenDeployment, a: string, b: string): boolean {
  return token.family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** An API error lands in the ledgers and an agent's context, so it is capped. */
function clip(text: string): string {
  return text.length <= 300 ? text : `${text.slice(0, 300)}…`
}
