/**
 * Screens an x402 payee through the tGBP API before the client signs, and
 * decides whether the spend policy lets the payment go ahead.
 */
import type { PayeeScreening } from '../agent/ledger.js'
import type { PayeeRiskThreshold, X402Rules } from '../agent/policy.js'
import type { ScreeningChain, TgbpClient } from '../api/client.js'
import { TgbpKitError } from '../errors.js'
import type { EvmTokenDeployment } from '../registry/index.js'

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

const DEFAULT_THRESHOLD: PayeeRiskThreshold = 'high'

/**
 * The tGBP API's screen of `payTo` on `token`'s chain. A testnet payee is not
 * screened. Every failure to screen, from a missing client to a malformed
 * answer, is `unavailable`, never a clean verdict. It never throws.
 */
export async function screenPayee(
  api: PayeeScreener | undefined,
  token: EvmTokenDeployment,
  payTo: string,
  rules: X402Rules | undefined,
): Promise<PayeeScreening> {
  if (token.network === 'testnet') return { verdict: 'skipped', reason: 'testnet' }
  const allowed = rules?.allowUnscreenedPayee === true
  const chain = Object.hasOwn(SCREENING_CHAINS, token.chain)
    ? SCREENING_CHAINS[token.chain]
    : undefined
  if (chain === undefined) {
    return { verdict: 'unavailable', error: `the tGBP API does not screen ${token.chain}`, allowed }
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
    data = (await api.screenAddress({ chain, address: payTo })).data
  } catch (error) {
    // A 422 unsupported_network, a 429, a 5xx or no response: the payee is unscreened.
    return unavailable(clip(error instanceof Error ? error.message : String(error)))
  }
  const screen = (data ?? {}) as Record<string, unknown>
  const { verdict, riskScore, directHit, sanctionsDesignations, screenedAt, fromCache } = screen
  if (verdict === 'unavailable') return unavailable('the tGBP API could not screen the payee')
  if (
    typeof verdict !== 'string' ||
    !Object.hasOwn(RISK, verdict) ||
    screen.chain !== chain ||
    typeof screen.address !== 'string' ||
    screen.address.toLowerCase() !== payTo.toLowerCase() ||
    !(riskScore === null || (typeof riskScore === 'number' && Number.isFinite(riskScore))) ||
    typeof directHit !== 'boolean' ||
    !Array.isArray(sanctionsDesignations) ||
    sanctionsDesignations.some((item) => typeof item !== 'string') ||
    typeof screenedAt !== 'string' ||
    typeof fromCache !== 'boolean'
  ) {
    // A screen of another address or chain must not clear this payee.
    return unavailable('the tGBP API answered with a screen the kit cannot read')
  }
  return {
    verdict: verdict as keyof typeof RISK,
    chain,
    riskScore,
    directHit,
    sanctionsDesignations: sanctionsDesignations as string[],
    screenedAt,
    fromCache,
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
    if (screening.allowed) return undefined
    return new TgbpKitError(
      'PAYEE_UNSCREENED',
      `${url} asks to pay ${payTo}, which could not be screened (${screening.error}), and the spend policy does not set x402.allowUnscreenedPayee; nothing was signed`,
      { details: { url, payTo, rule: 'allowUnscreenedPayee', screening } },
    )
  }
  const threshold = rules?.payeeRiskThreshold ?? DEFAULT_THRESHOLD
  if (RISK[screening.verdict] < RISK[threshold]) return undefined
  return new TgbpKitError(
    'PAYEE_HIGH_RISK',
    `${url} asks to pay ${payTo}, which the tGBP API screened as ${screening.verdict} risk, at or above the spend policy's payee risk threshold (${threshold}); nothing was signed`,
    { details: { url, payTo, rule: 'payeeRiskThreshold', threshold, screening } },
  )
}

/** An API error lands in the ledgers and an agent's context, so it is capped. */
function clip(text: string): string {
  return text.length <= 300 ? text : `${text.slice(0, 300)}…`
}
