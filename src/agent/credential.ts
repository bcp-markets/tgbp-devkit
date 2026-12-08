/**
 * The tGBP agent credential: a W3C Verifiable Credential secured as a JWT (`typ: vc+jwt`,
 * `alg: EdDSA`). The tGBP API issues one to each agent of a verified client, and the client can
 * revoke it. The spend guard asks the API for its status before each action that moves value; the
 * x402 facilitator verifies it and checks the API's revocation list before it settles.
 *
 * It uses Web Crypto and `fetch` only, so the facilitator Worker runs the same code.
 */

/** The key in an x402 payment payload's `extensions` that carries the agent's credential. */
export const AGENT_CREDENTIAL_EXTENSION = 'tgbpAgentCredential'

/** The value under `AGENT_CREDENTIAL_EXTENSION`: the credential as the tGBP API issued it. */
export interface AgentCredentialExtension {
  credential: string
}

/** The longest a status answer or a revocation list is reused, in milliseconds. */
export const MAX_STATUS_CACHE_MS = 10_000

/** How long a status or revocation list request may take before it counts as unreachable. */
export const STATUS_TIMEOUT_MS = 5_000

/**
 * How long a key the issuer listed is trusted without reading its keys again. A key the issuer
 * drops still verifies for up to this long; revoking the credential takes effect sooner.
 */
export const MAX_KEY_AGE_MS = 10 * 60_000

/** The longest credential the kit reads, in characters. */
export const MAX_CREDENTIAL_LENGTH = 8 * 1024

/** A wallet the credential names: tGBP's chain name and the address, as the client registered it. */
export interface CredentialWallet {
  chain: string
  address: string
}

/** A credential decoded and checked for shape. Its signature is not verified until `verifyAgentCredential`. */
export interface AgentCredential {
  /** The compact JWT. */
  jwt: string
  /** The credential id, the JWT's `jti`: the id the status endpoint and the revocation list use. */
  id: string
  /** The issuer, an https origin such as `https://sandbox.tgbp.io`. */
  issuer: string
  /** The issuer key that signed it. */
  kid: string
  /** When it stops being valid, in milliseconds since the epoch. */
  expiresAt: number
  /** When it starts being valid, in milliseconds since the epoch. */
  notBefore: number
  /** Where the issuer answers whether it is still good. */
  statusUrl: string
  /** The wallets the agent pays from. */
  wallets: CredentialWallet[]
  signingInput: Uint8Array
  signature: Uint8Array
}

/** Thrown for a credential that is not a well-formed tGBP agent credential. */
export class MalformedCredential extends Error {
  constructor(message: string) {
    super(`malformed agent credential: ${message}`)
    this.name = 'MalformedCredential'
  }
}

/** Decodes a credential and checks its shape. Throws `MalformedCredential`. Verifies nothing. */
export function decodeAgentCredential(jwt: unknown): AgentCredential {
  if (typeof jwt !== 'string' || jwt.length === 0) throw new MalformedCredential('not a string')
  if (jwt.length > MAX_CREDENTIAL_LENGTH) {
    throw new MalformedCredential(`longer than ${MAX_CREDENTIAL_LENGTH} characters`)
  }
  const parts = jwt.split('.')
  if (parts.length !== 3) throw new MalformedCredential('not a compact JWT')
  const [headerText, payloadText, signatureText] = parts as [string, string, string]
  const header = jsonPart(headerText, 'header')
  const payload = jsonPart(payloadText, 'payload')
  if (header.alg !== 'EdDSA') throw new MalformedCredential('alg is not EdDSA')
  if (header.typ !== 'vc+jwt') throw new MalformedCredential('typ is not vc+jwt')
  if (typeof header.kid !== 'string' || header.kid === '') {
    throw new MalformedCredential('no kid')
  }

  const types = payload.type
  if (!Array.isArray(types) || !types.includes('TgbpAgentCredential')) {
    throw new MalformedCredential('not a TgbpAgentCredential')
  }
  const { jti, iss, exp, nbf } = payload
  if (typeof jti !== 'string' || !/^[0-9a-f-]{36}$/i.test(jti)) {
    throw new MalformedCredential('jti is not a credential id')
  }
  const issuer = httpsOrigin(iss)
  if (issuer === undefined || issuer !== iss) {
    throw new MalformedCredential('iss is not an https origin')
  }
  if (!isSeconds(exp)) throw new MalformedCredential('no exp')
  if (!isSeconds(nbf)) throw new MalformedCredential('no nbf')

  const status = payload.credentialStatus
  const statusUrl = isRecord(status) && typeof status.id === 'string' ? status.id : undefined
  // A status URL on another host would let a tampered credential answer for itself.
  if (statusUrl === undefined || httpsOrigin(statusUrl) !== issuer) {
    throw new MalformedCredential("credentialStatus.id is not on the issuer's host")
  }

  const subject = payload.credentialSubject
  const wallets = isRecord(subject) ? subject.wallets : undefined
  if (
    !Array.isArray(wallets) ||
    wallets.length === 0 ||
    !wallets.every(
      (wallet) =>
        isRecord(wallet) && typeof wallet.chain === 'string' && typeof wallet.address === 'string',
    )
  ) {
    throw new MalformedCredential('credentialSubject.wallets is not a list of wallets')
  }

  return {
    jwt,
    id: jti.toLowerCase(),
    issuer,
    kid: header.kid,
    expiresAt: exp * 1000,
    notBefore: nbf * 1000,
    statusUrl,
    wallets: (wallets as CredentialWallet[]).map(({ chain, address }) => ({ chain, address })),
    signingInput: new TextEncoder().encode(`${headerText}.${payloadText}`),
    signature: base64UrlBytes(signatureText, 'signature'),
  }
}

/** A key from the issuer's JWKS. */
export interface IssuerJwk {
  kty?: unknown
  crv?: unknown
  x?: unknown
  kid?: unknown
}

/**
 * True when `credential` is signed by the Ed25519 key in `keys` whose `kid` it names. False when
 * no such key is listed or the signature does not verify. Throws `IssuerUnreachable` when the
 * listed key cannot be imported.
 */
export async function verifyAgentCredential(
  credential: AgentCredential,
  keys: readonly IssuerJwk[],
): Promise<boolean> {
  const jwk = keys.find(
    (key) =>
      key.kid === credential.kid &&
      key.kty === 'OKP' &&
      key.crv === 'Ed25519' &&
      typeof key.x === 'string',
  )
  if (jwk === undefined) return false
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'OKP', crv: 'Ed25519', x: jwk.x as string },
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
  } catch (error) {
    // A key the issuer published but no one can use is the issuer's fault, not the credential's.
    throw new IssuerUnreachable(
      `the issuer's key ${credential.kid} cannot be read: ${errorMessage(error)}`,
    )
  }
  return crypto.subtle.verify(
    { name: 'Ed25519' },
    key,
    credential.signature as Uint8Array<ArrayBuffer>,
    credential.signingInput as Uint8Array<ArrayBuffer>,
  )
}

/**
 * The credential's address that is `payer`, or undefined. EVM addresses match whatever their
 * case; the chain is not compared, because one key holds the same address on every EVM chain.
 */
export function namedWallet(
  credential: AgentCredential,
  payer: string,
): CredentialWallet | undefined {
  const evm = /^0x[0-9a-fA-F]{40}$/.test(payer)
  return credential.wallets.find((wallet) =>
    evm ? wallet.address.toLowerCase() === payer.toLowerCase() : wallet.address === payer,
  )
}

/**
 * What the issuer says of a credential. `unknown` is an issuer that does not know it.
 * `unreachable` is no answer, or with `unreadable` one the kit could not read.
 */
export type CredentialStatus =
  | { state: 'active' }
  | { state: 'revoked'; revokedAt?: string }
  | { state: 'expired' }
  | { state: 'unknown' }
  | { state: 'unreachable'; error: string; unreadable?: true }

export interface StatusCheckerOptions {
  /** How long an answer is reused. At most, and by default, `MAX_STATUS_CACHE_MS`. */
  cacheMs?: number
  fetch?: typeof fetch
  /** Clock in milliseconds, for tests. */
  now?: () => number
}

/**
 * Asks the issuer for one credential's status, reusing an answer for at most `cacheMs`. A
 * credential past its `exp` is expired without asking. A revocation is final, so it is kept.
 */
export class CredentialStatusChecker {
  private readonly cacheMs: number
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private answer?: { status: CredentialStatus; at: number }
  private asking?: Promise<CredentialStatus>

  constructor(
    readonly credential: AgentCredential,
    options: StatusCheckerOptions = {},
  ) {
    this.cacheMs = cacheWindow(options.cacheMs)
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? Date.now
  }

  async check(signal?: AbortSignal): Promise<CredentialStatus> {
    signal?.throwIfAborted()
    if (this.now() >= this.credential.expiresAt) return { state: 'expired' }
    const { answer } = this
    if (answer?.status.state === 'revoked') return answer.status
    if (answer && fresh(answer.at, this.now(), this.cacheMs)) return answer.status
    // One request at a time: concurrent payments share it. It runs on its own timeout, so a
    // caller's abort ends only that caller's wait.
    this.asking ??= this.ask().finally(() => {
      this.asking = undefined
    })
    return untilAborted(this.asking, signal)
  }

  private async ask(): Promise<CredentialStatus> {
    const at = this.now()
    const status = await readStatus(this.credential, this.fetchFn)
    // No answer is not reused: the next payment asks again.
    if (status.state !== 'unreachable') this.answer = { status, at }
    return status
  }
}

async function readStatus(
  credential: AgentCredential,
  fetchFn: typeof fetch,
): Promise<CredentialStatus> {
  let response: Response
  try {
    response = await fetchFn(credential.statusUrl, REQUEST)
  } catch (error) {
    return { state: 'unreachable', error: `the status request failed: ${errorMessage(error)}` }
  }
  const unreadable = (error: string): CredentialStatus => ({
    state: 'unreachable',
    error,
    unreadable: true,
  })
  if (response.status === 404) return { state: 'unknown' }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const error = `the status endpoint answered ${response.status}`
    // Only an outage may pass under allowUnreachableCredentialStatus; any other refusal is an answer.
    const outage = response.status >= 500 || response.status === 429
    return outage ? { state: 'unreachable', error } : unreadable(error)
  }
  const data = await response.json().then(
    (body: unknown) => (isRecord(body) && isRecord(body.data) ? body.data : undefined),
    () => undefined,
  )
  if (data === undefined) return unreadable('the status answer is not JSON with data')
  if (
    typeof data.credential_id !== 'string' ||
    data.credential_id.toLowerCase() !== credential.id
  ) {
    return unreadable('the status answer is for another credential')
  }
  if (typeof data.valid !== 'boolean') return unreadable('the status answer has no valid flag')
  switch (data.status) {
    case 'active':
      return data.valid ? { state: 'active' } : { state: 'expired' }
    case 'revoked':
      return {
        state: 'revoked',
        ...(typeof data.revoked_at === 'string' ? { revokedAt: data.revoked_at } : {}),
      }
    case 'expired':
      return { state: 'expired' }
    default:
      return unreadable('the status answer has an unknown status')
  }
}

export interface RevocationListOptions {
  /** How long the list is reused. At most, and by default, `MAX_STATUS_CACHE_MS`. */
  cacheMs?: number
  fetch?: typeof fetch
  /** Clock in milliseconds, for tests. */
  now?: () => number
}

/** Thrown when the issuer's revocation list or keys cannot be read. */
export class IssuerUnreachable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IssuerUnreachable'
  }
}

/**
 * The issuer's list of revoked credential ids, read again once it is `cacheMs` old. It lists only
 * credentials not yet expired, so check `exp` as well.
 */
export class RevocationList {
  private readonly url: string
  private readonly cacheMs: number
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private list?: { ids: Set<string>; at: number }
  private reading?: Promise<Set<string>>

  constructor(issuer: string, options: RevocationListOptions = {}) {
    this.url = `${issuer}/api/v1/public/agent-credentials/revoked`
    this.cacheMs = cacheWindow(options.cacheMs)
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? Date.now
  }

  /** True when `id` is revoked. Throws `IssuerUnreachable` when the list cannot be read. */
  async has(id: string): Promise<boolean> {
    return (await this.ids()).has(id.toLowerCase())
  }

  private async ids(): Promise<Set<string>> {
    const { list } = this
    if (list && fresh(list.at, this.now(), this.cacheMs)) return list.ids
    this.reading ??= this.read().finally(() => {
      this.reading = undefined
    })
    return this.reading
  }

  private async read(): Promise<Set<string>> {
    const at = this.now()
    const body = await getJson(this.fetchFn, this.url, 'the revocation list')
    const revoked = isRecord(body) && isRecord(body.data) ? body.data.revoked : undefined
    if (!Array.isArray(revoked) || !revoked.every((id) => typeof id === 'string')) {
      throw new IssuerUnreachable('the revocation list is unreadable')
    }
    const ids = new Set((revoked as string[]).map((id) => id.toLowerCase()))
    this.list = { ids, at }
    return ids
  }
}

/** The issuer's keys, from its JWKS, read again on an unknown `kid` at most every `cacheMs`. */
export class IssuerKeys {
  private readonly url: string
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly refreshMs: number
  private readonly maxAgeMs: number
  private keys?: { list: IssuerJwk[]; at: number }
  private reading?: Promise<IssuerJwk[]>

  /** `cacheMs` spaces the reads an unknown `kid` causes; `maxAgeMs` is how long known keys are kept. */
  constructor(issuer: string, options: RevocationListOptions & { maxAgeMs?: number } = {}) {
    this.url = `${issuer}/.well-known/jwks.json`
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? Date.now
    this.refreshMs = cacheWindow(options.cacheMs)
    this.maxAgeMs = options.maxAgeMs ?? MAX_KEY_AGE_MS
    if (!Number.isFinite(this.maxAgeMs) || this.maxAgeMs < 0) {
      throw new RangeError('the key cache must be 0 ms or more')
    }
  }

  /** The keys, fresh enough to hold `kid` if the issuer lists it. Throws `IssuerUnreachable`. */
  async forKid(kid: string): Promise<IssuerJwk[]> {
    const { keys } = this
    if (keys) {
      const listed = keys.list.some((key) => key.kid === kid)
      if (fresh(keys.at, this.now(), listed ? this.maxAgeMs : this.refreshMs)) return keys.list
    }
    this.reading ??= this.read().finally(() => {
      this.reading = undefined
    })
    return this.reading
  }

  private async read(): Promise<IssuerJwk[]> {
    const at = this.now()
    const body = await getJson(this.fetchFn, this.url, "the issuer's keys")
    const list = isRecord(body) ? body.keys : undefined
    if (!Array.isArray(list) || !list.every(isRecord)) {
      throw new IssuerUnreachable("the issuer's keys are unreadable")
    }
    this.keys = { list: list as IssuerJwk[], at }
    return this.keys.list
  }
}

async function getJson(fetchFn: typeof fetch, url: string, what: string): Promise<unknown> {
  let response: Response
  try {
    response = await fetchFn(url, REQUEST)
  } catch (error) {
    throw new IssuerUnreachable(`${what} could not be read: ${errorMessage(error)}`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new IssuerUnreachable(`${what} answered ${response.status}`)
  }
  try {
    return await response.json()
  } catch {
    throw new IssuerUnreachable(`${what} is not JSON`)
  }
}

function cacheWindow(cacheMs: number | undefined): number {
  if (cacheMs === undefined) return MAX_STATUS_CACHE_MS
  if (!Number.isFinite(cacheMs) || cacheMs < 0 || cacheMs > MAX_STATUS_CACHE_MS) {
    throw new RangeError(`the status cache must be 0 to ${MAX_STATUS_CACHE_MS} ms`)
  }
  return cacheMs
}

/**
 * Every read from the issuer: JSON, a timeout, and no redirects, so an answer comes only from
 * the issuer's own origin. A redirect comes back as a response that is not ok, and is refused
 * as an answer, not passed as an outage.
 */
const REQUEST = {
  headers: { accept: 'application/json' },
  redirect: 'manual',
  get signal() {
    return AbortSignal.timeout(STATUS_TIMEOUT_MS)
  },
} satisfies RequestInit

/** True while an answer read at `at` is younger than `maxAgeMs`; a clock that went back is not. */
function fresh(at: number, now: number, maxAgeMs: number): boolean {
  return now >= at && now - at < maxAgeMs
}

/** The promise's result, or the signal's reason if it aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** The URL's https origin, or undefined when it is not an https URL. */
function httpsOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' ? url.origin : undefined
  } catch {
    return undefined
  }
}

function jsonPart(text: string, what: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(base64UrlBytes(text, what)))
  } catch (error) {
    if (error instanceof MalformedCredential) throw error
    throw new MalformedCredential(`the ${what} is not JSON`)
  }
  if (!isRecord(value)) throw new MalformedCredential(`the ${what} is not a JSON object`)
  return value
}

function base64UrlBytes(text: string, what: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new MalformedCredential(`the ${what} is not base64url`)
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  let binary: string
  try {
    binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
  } catch {
    throw new MalformedCredential(`the ${what} is not base64url`)
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
