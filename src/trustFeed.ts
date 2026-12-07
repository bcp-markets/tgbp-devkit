/**
 * The tGBP trust feed: a signed agent manifest naming tGBP's token contracts, and a signed
 * reserves attestation. Both are Ed25519 JWS in the flattened JSON serialization, verified
 * against the JWKS the manifest names. `verifyTrustFeed` fetches and checks all three.
 *
 * It uses WebCrypto and `fetch` only, so it runs in Node 20+, browsers and edge runtimes.
 */
import type { ChainKey } from './registry/index.js'

/** The production agent manifest. Its sandbox twin is on `https://sandbox.tgbp.io`. */
export const TRUST_FEED_MANIFEST_URL = 'https://api.tgbp.io/.well-known/tgbp-agent-manifest.json'

const MANIFEST_PATH = '/.well-known/tgbp-agent-manifest.json'
const MANIFEST_TYP = 'tgbp-agent-manifest+jws'
const MANIFEST_TYPE = 'tgbp.agent-manifest'
const ATTESTATION_TYP = 'tgbp-reserves-attestation+jws'
const ATTESTATION_TYPE = 'tgbp.reserves-attestation'

/** One tGBP deployment the manifest names. */
export interface TrustFeedContract {
  chain: string
  /** `evm` or `solana`. */
  chain_type: string
  network: 'mainnet' | 'testnet'
  /** The ERC-20 contract on EVM chains; the SPL mint on Solana. */
  address: string
  decimals: number
}

/** The signed agent manifest's payload. */
export interface TrustFeedManifest {
  type: 'tgbp.agent-manifest'
  version: number
  /** The API origin that signed it, e.g. `https://api.tgbp.io`. */
  issuer: string
  signed_at: string
  expires_at: string
  token: { symbol: string; contracts: TrustFeedContract[] }
  reserves_attestation_url: string
  jwks_url: string
  x402?: { facilitator_url: string; schemes: string[] }
}

/** The signed reserves attestation's payload. */
export interface ReservesAttestation {
  type: 'tgbp.reserves-attestation'
  version: number
  issuer: string
  token: string
  /** `withheld` when either half did not pass publication; every figure is then null. */
  status: 'published' | 'withheld'
  signed_at: string
  expires_at: string
  /** Reserves in GBP, two decimal places. */
  reserves_gbp: string | null
  /** The date of the reserve composition. */
  reserves_as_of: string | null
  /** tGBP supply across the published chains, two decimal places. */
  supply: string | null
  /** The time of the oldest chain reading. */
  supply_as_of: string | null
  /** The halves held back: `reserves`, `supply` or both. */
  withheld: string[]
}

export interface VerifyTrustFeedOptions {
  /** The chain `tokenAddress` is on, as the manifest names it: `base`, `solana`, … */
  chain: ChainKey | (string & {})
  /** The tGBP address you hold or are about to pay with. */
  tokenAddress: string
  /** The API origin, e.g. `https://sandbox.tgbp.io`. The manifest is at its `/.well-known/` path. */
  baseUrl?: string
  /** The manifest URL. Default `TRUST_FEED_MANIFEST_URL`; overrides `baseUrl`. */
  manifestUrl?: string
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
  now?: () => Date
}

export interface TrustFeedVerification {
  /**
   * True only when both documents verify, neither has expired, `tokenAddress` is tGBP on
   * `chain`, and the attestation is `published`.
   */
  ok: boolean
  /** Why `ok` is false, one line each; empty when it is true. */
  reasons: string[]
  /** The manifest payload, once its signature verifies. Trust it only when `ok` is true. */
  manifest?: TrustFeedManifest
  /**
   * The attestation payload, once its signature verifies. A `withheld` one is returned with
   * `ok` false, so you can see which half was held back.
   */
  attestation?: ReservesAttestation
}

interface Jwk {
  kty?: unknown
  crv?: unknown
  x?: unknown
  kid?: unknown
  alg?: unknown
  use?: unknown
}

/**
 * Fetch the agent manifest, its JWKS and the reserves attestation, and check that
 * `tokenAddress` is tGBP on `chain` and the reserves are published. Every URL must be on the
 * manifest's own issuer origin, and the manifest must come from that origin. A failed check is
 * returned in `reasons`, never thrown.
 */
export async function verifyTrustFeed(
  options: VerifyTrustFeedOptions,
): Promise<TrustFeedVerification> {
  const reasons: string[] = []
  const fail = (reason: string, partial: Partial<TrustFeedVerification> = {}) => ({
    ok: false,
    reasons: [...reasons, reason],
    ...partial,
  })
  const fetchFn = options.fetch ?? globalThis.fetch
  const now = (options.now ?? (() => new Date()))()
  const manifestUrl =
    options.manifestUrl ??
    (options.baseUrl
      ? `${options.baseUrl.replace(/\/+$/, '')}${MANIFEST_PATH}`
      : TRUST_FEED_MANIFEST_URL)

  const manifestJws = await fetchJson(fetchFn, manifestUrl, 'manifest')
  if (typeof manifestJws === 'string') return fail(manifestJws)
  const unverified = decodeJws(manifestJws)
  if (typeof unverified === 'string') return fail(`manifest: ${unverified}`)
  const claimed = unverified.payload as Partial<TrustFeedManifest>
  const issuer = claimed.issuer
  if (typeof issuer !== 'string' || originOf(issuer) !== issuer) {
    return fail('manifest: issuer is not an https origin')
  }
  if (originOf(manifestUrl) !== issuer) {
    return fail(`manifest: fetched from ${manifestUrl}, but its issuer is ${issuer}`)
  }
  for (const field of ['jwks_url', 'reserves_attestation_url'] as const) {
    const url = claimed[field]
    if (typeof url !== 'string' || originOf(url) !== issuer) {
      return fail(`manifest: ${field} is not on the issuer origin ${issuer}`)
    }
  }
  const jwksUrl = claimed.jwks_url as string
  const attestationUrl = claimed.reserves_attestation_url as string

  const jwks = await fetchJson(fetchFn, jwksUrl, 'JWKS')
  if (typeof jwks === 'string') return fail(jwks)
  const keys = (jwks as { keys?: unknown }).keys
  if (!Array.isArray(keys)) return fail('JWKS: no keys array')

  const manifestProblem = await verifyDocument(unverified, keys, MANIFEST_TYP)
  if (manifestProblem) return fail(`manifest: ${manifestProblem}`)
  const manifest = claimed as TrustFeedManifest
  reasons.push(
    ...payloadProblems(manifest, MANIFEST_TYPE, issuer, now).map((r) => `manifest: ${r}`),
  )

  const contracts = Array.isArray(manifest.token?.contracts) ? manifest.token.contracts : []
  const contract = contracts.find((c) => c?.chain === options.chain)
  if (!contract) {
    reasons.push(`manifest: names no tGBP contract on ${options.chain}`)
  } else if (!sameAddress(contract, options.tokenAddress)) {
    reasons.push(
      `token address ${options.tokenAddress} is not tGBP on ${options.chain}: the manifest names ${contract.address}`,
    )
  }

  const attestationJws = await fetchJson(fetchFn, attestationUrl, 'attestation')
  if (typeof attestationJws === 'string') return fail(attestationJws, { manifest })
  const attestationDoc = decodeJws(attestationJws)
  if (typeof attestationDoc === 'string')
    return fail(`attestation: ${attestationDoc}`, { manifest })
  const attestationProblem = await verifyDocument(attestationDoc, keys, ATTESTATION_TYP)
  if (attestationProblem) return fail(`attestation: ${attestationProblem}`, { manifest })
  const attestation = attestationDoc.payload as unknown as ReservesAttestation
  reasons.push(
    ...payloadProblems(attestation, ATTESTATION_TYPE, issuer, now).map((r) => `attestation: ${r}`),
  )
  if (attestation.status !== 'published' && attestation.status !== 'withheld') {
    reasons.push(`attestation: status is ${String(attestation.status)}, not published`)
  } else if (attestation.status === 'withheld') {
    const halves = Array.isArray(attestation.withheld) ? attestation.withheld.join(' and ') : ''
    reasons.push(
      `attestation: withheld${halves ? ` (${halves})` : ''}, so no reserve figure is vouched for`,
    )
  }

  return { ok: reasons.length === 0, reasons, manifest, attestation }
}

interface DecodedJws {
  protected: string
  payload: Record<string, unknown>
  /** The raw base64url payload, the signed bytes' second half. */
  payloadB64: string
  header: Record<string, unknown>
  signature: Uint8Array<ArrayBuffer>
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  what: string,
): Promise<Record<string, unknown> | string> {
  let response: Response
  try {
    // No redirects: the origin checks hold only for the URL actually fetched.
    response = await fetchFn(url, { headers: { accept: 'application/json' }, redirect: 'error' })
  } catch (error) {
    return `${what}: could not fetch ${url} (${error instanceof Error ? error.message : String(error)})`
  }
  if (!response.ok) return `${what}: ${url} answered HTTP ${response.status}`
  try {
    const body = (await response.json()) as unknown
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return `${what}: ${url} did not return a JSON object`
    }
    return body as Record<string, unknown>
  } catch {
    return `${what}: ${url} did not return JSON`
  }
}

function decodeJws(jws: Record<string, unknown>): DecodedJws | string {
  const { protected: protectedB64, payload: payloadB64, signature } = jws
  if (
    typeof protectedB64 !== 'string' ||
    typeof payloadB64 !== 'string' ||
    typeof signature !== 'string'
  ) {
    return 'not a flattened JWS (protected, payload and signature)'
  }
  const header = decodeJsonPart(protectedB64)
  const payload = decodeJsonPart(payloadB64)
  const sig = base64UrlDecode(signature)
  if (!header || !payload || !sig) return 'a JWS part is not valid base64url JSON'
  return { protected: protectedB64, payload, payloadB64, header, signature: sig }
}

/** Checks the header and the Ed25519 signature. Returns the problem, or null. */
async function verifyDocument(
  doc: DecodedJws,
  keys: unknown[],
  typ: string,
): Promise<string | null> {
  const { alg, kid } = doc.header
  if (alg !== 'EdDSA') return `alg is ${String(alg)}, not EdDSA`
  if (doc.header.typ !== typ) return `typ is ${String(doc.header.typ)}, not ${typ}`
  const candidates = (keys as Jwk[]).filter(
    (k) =>
      k?.kty === 'OKP' &&
      k.crv === 'Ed25519' &&
      typeof k.x === 'string' &&
      (k.alg === undefined || k.alg === 'EdDSA') &&
      (k.use === undefined || k.use === 'sig') &&
      (kid === undefined || k.kid === kid),
  )
  if (candidates.length === 0) return `no Ed25519 key in the JWKS matches kid ${String(kid)}`
  const signed = new TextEncoder().encode(`${doc.protected}.${doc.payloadB64}`)
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'OKP', crv: 'Ed25519', x: jwk.x as string },
        { name: 'Ed25519' },
        false,
        ['verify'],
      )
      if (await crypto.subtle.verify({ name: 'Ed25519' }, key, doc.signature, signed)) return null
    } catch {
      // A key that does not import cannot vouch for anything; try the next.
    }
  }
  return 'signature does not verify against the JWKS'
}

function payloadProblems(
  payload: { type?: unknown; issuer?: unknown; expires_at?: unknown },
  type: string,
  issuer: string,
  now: Date,
): string[] {
  const problems: string[] = []
  if (payload.type !== type) problems.push(`type is ${String(payload.type)}, not ${type}`)
  if (payload.issuer !== issuer) problems.push(`issuer is ${String(payload.issuer)}, not ${issuer}`)
  const expiresAt = typeof payload.expires_at === 'string' ? Date.parse(payload.expires_at) : NaN
  if (Number.isNaN(expiresAt)) problems.push('expires_at is missing or not a date')
  else if (now.getTime() >= expiresAt) problems.push(`expired at ${payload.expires_at}`)
  return problems
}

function sameAddress(contract: TrustFeedContract, address: string): boolean {
  if (typeof contract.address !== 'string' || typeof address !== 'string') return false
  // EVM addresses are hex, so checksum case carries no meaning; Solana's base58 is case-sensitive.
  return contract.chain_type === 'evm'
    ? contract.address.toLowerCase() === address.toLowerCase()
    : contract.address === address
}

/** The URL's https origin, or null when it is not an https URL. */
function originOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' ? parsed.origin : null
  } catch {
    return null
  }
}

function decodeJsonPart(part: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(part)
  if (!bytes) return null
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null
  try {
    const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
    return Uint8Array.from(binary, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}
