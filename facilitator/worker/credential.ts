/**
 * The facilitator's check of the agent credential a payment carries: the tGBP API signed it, it
 * is in date, it names the payer, and the API has not revoked it. The issuer's keys and its
 * revocation list are read through `fetch` and cached, the list for at most ten seconds.
 */
import {
  type AgentCredential,
  decodeAgentCredential,
  IssuerKeys,
  IssuerUnreachable,
  MalformedCredential,
  namedWallet,
  RevocationList,
  verifyAgentCredential,
} from '../../src/agent/credential.js'

/** Why a credentialed payment is refused, as the x402 `invalidReason` or `errorReason`. */
export type CredentialRefusal =
  | 'agent_credential_invalid'
  | 'agent_credential_expired'
  | 'agent_credential_revoked'
  | 'agent_credential_payer_mismatch'
  | 'agent_credential_unverifiable'

export type CredentialVerdict =
  | { ok: true; id: string }
  | { ok: false; reason: CredentialRefusal; id?: string; detail: string }

/** What `handle` needs to check a credential; `AgentCredentials` in the Worker, a fake in tests. */
export interface CredentialChecker {
  check(credential: unknown, payer: string | undefined): Promise<CredentialVerdict>
}

/** How far ahead of the facilitator's clock a credential's `nbf` may be. */
const CLOCK_SKEW_MS = 60_000

export interface AgentCredentialsOptions {
  fetch?: typeof fetch
  /** Clock in milliseconds, for tests. */
  now?: () => number
}

/** Checks credentials from one issuer. Keep one per Durable Object, so its caches are shared. */
export class AgentCredentials implements CredentialChecker {
  private readonly keys: IssuerKeys
  private readonly revoked: RevocationList
  private readonly now: () => number

  constructor(
    readonly issuer: string,
    options: AgentCredentialsOptions = {},
  ) {
    this.keys = new IssuerKeys(issuer, options)
    this.revoked = new RevocationList(issuer, options)
    this.now = options.now ?? Date.now
  }

  async check(value: unknown, payer: string | undefined): Promise<CredentialVerdict> {
    let credential: AgentCredential
    try {
      const jwt =
        typeof value === 'object' && value !== null
          ? (value as Record<string, unknown>).credential
          : undefined
      credential = decodeAgentCredential(jwt)
    } catch (error) {
      if (!(error instanceof MalformedCredential)) throw error
      return { ok: false, reason: 'agent_credential_invalid', detail: error.message }
    }
    const { id } = credential
    const refuse = (reason: CredentialRefusal, detail: string): CredentialVerdict => ({
      ok: false,
      reason,
      id,
      detail,
    })
    if (credential.issuer !== this.issuer) {
      return refuse(
        'agent_credential_invalid',
        `issued by ${credential.issuer}, not ${this.issuer}`,
      )
    }
    try {
      const keys = await this.keys.forKid(credential.kid)
      if (!(await verifyAgentCredential(credential, keys))) {
        return refuse('agent_credential_invalid', 'the signature does not verify')
      }
    } catch (error) {
      if (!(error instanceof IssuerUnreachable)) throw error
      return refuse('agent_credential_unverifiable', error.message)
    }
    const now = this.now()
    if (now >= credential.expiresAt) return refuse('agent_credential_expired', 'past its exp')
    if (now + CLOCK_SKEW_MS < credential.notBefore) {
      return refuse('agent_credential_invalid', 'not valid yet')
    }
    if (payer === undefined || namedWallet(credential, payer) === undefined) {
      return refuse('agent_credential_payer_mismatch', 'the payer is not a wallet it names')
    }
    try {
      if (await this.revoked.has(id)) return refuse('agent_credential_revoked', 'revoked')
    } catch (error) {
      if (!(error instanceof IssuerUnreachable)) throw error
      return refuse('agent_credential_unverifiable', error.message)
    }
    return { ok: true, id }
  }
}

/**
 * The issuer whose credentials the facilitator accepts: `AGENT_CREDENTIAL_ISSUER` when set, else
 * the tGBP API for the chain's network. Throws `RangeError` for a value that is not an https origin.
 */
export function credentialIssuer(configured: string | undefined, mainnet: boolean): string {
  if (configured === undefined || configured === '') {
    return mainnet ? 'https://api.tgbp.io' : 'https://sandbox.tgbp.io'
  }
  let url: URL
  try {
    url = new URL(configured)
  } catch {
    throw new RangeError('AGENT_CREDENTIAL_ISSUER must be an https origin')
  }
  if (url.protocol !== 'https:' || url.origin !== configured) {
    throw new RangeError('AGENT_CREDENTIAL_ISSUER must be an https origin, with no path or slash')
  }
  return configured
}
