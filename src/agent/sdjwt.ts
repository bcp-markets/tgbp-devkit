/**
 * The SD-JWT checks an AP2 mandate needs: compact parsing, ES256 signatures,
 * selective disclosures (RFC 9901), and the delegation chain AP2 builds from
 * them (a root SD-JWT, then key-binding hops joined by `~~`).
 *
 * Everything here verifies; nothing signs. Any token that does not verify
 * throws, and the message says why.
 */
import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto'

/** One SD-JWT: the signed JWT and the disclosures that travel with it. */
export interface SdJwt {
  /** The signed JWT, `header.payload.signature`. */
  jwt: string
  disclosures: string[]
  header: Record<string, unknown>
  /** The signed payload, before any disclosure is applied. */
  payload: Record<string, unknown>
}

/** A verified hop: its token and its payload with every disclosure applied. */
export interface VerifiedHop {
  token: SdJwt
  claims: Record<string, unknown>
}

/** An EC P-256 public key, as a JWK. */
export interface PublicJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
  kid?: string
}

/** Key-binding hop types: a terminal hop names no next key, an intermediate one does. */
const TERMINAL_TYP = ['kb+sd-jwt', 'kb-sd-jwt']
const INTERMEDIATE_TYP = ['kb+sd-jwt+kb', 'kb-sd-jwt+kb']
const HASHES: Record<string, string> = {
  'sha-256': 'sha256',
  'sha-384': 'sha384',
  'sha-512': 'sha512',
}

/** Splits a `~~`-joined chain into its SD-JWTs, root first. */
export function parseChain(text: string): SdJwt[] {
  if (typeof text !== 'string' || text.trim() !== text || text === '') {
    throw new Error('the mandate must be a compact SD-JWT string')
  }
  const segments = text.split('~~')
  // Joining drops each earlier segment's closing `~`; put it back.
  return segments.map((segment, index) =>
    parseSdJwt(index < segments.length - 1 && !segment.endsWith('~') ? `${segment}~` : segment),
  )
}

/** Parses one compact SD-JWT, `jwt~disclosure~…~`. A trailing key-binding JWT is refused. */
export function parseSdJwt(text: string): SdJwt {
  const parts = text.split('~')
  if (parts.length < 2) throw new Error('an SD-JWT must end with "~"')
  const last = parts.pop()
  // A trailing key-binding JWT needs a verifier's nonce, which the kit never issues.
  if (last !== '') throw new Error('an SD-JWT with a trailing key-binding JWT is not accepted')
  const [jwt, ...disclosures] = parts
  if (jwt === undefined || jwt === '') throw new Error('an SD-JWT needs a signed JWT')
  if (disclosures.some((disclosure) => disclosure === '')) {
    throw new Error('an SD-JWT has an empty disclosure')
  }
  const sections = jwt.split('.')
  if (sections.length !== 3) throw new Error('a JWT must be header.payload.signature')
  return {
    jwt,
    disclosures,
    header: decodeObject(sections[0] as string, 'JWT header'),
    payload: decodeObject(sections[1] as string, 'JWT payload'),
  }
}

/** Reads a JWK and refuses anything but an EC P-256 public key. */
export function publicKeyOf(jwk: unknown): KeyObject {
  if (!isRecord(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw new Error('a mandate key must be an EC P-256 JWK')
  }
  // Never accept, and so never hold, a private key.
  if ('d' in jwk) throw new Error('a mandate key must be a public key; remove its "d"')
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
    throw new Error('a mandate key needs "x" and "y"')
  }
  try {
    return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' })
  } catch (cause) {
    throw new Error('a mandate key is not a valid P-256 point', { cause })
  }
}

/** True when the JWT's ES256 signature verifies under `key`. */
export function signatureVerifies(token: SdJwt, key: KeyObject): boolean {
  if (token.header.alg !== 'ES256') return false
  const [header, payload, signature] = token.jwt.split('.') as [string, string, string]
  const bytes = fromBase64url(signature)
  // ES256 is r || s, 32 bytes each.
  if (bytes.length !== 64) return false
  return verify(
    'sha256',
    Buffer.from(`${header}.${payload}`, 'ascii'),
    { key, dsaEncoding: 'ieee-p1363' },
    bytes,
  )
}

/** The claim that carries an AP2 mandate. The holder may withhold nothing under it. */
const MANDATE_CLAIM = 'delegate_payload'

/**
 * `value` for an error message, cut to 64 characters: a mandate's strings
 * come from its signers and the agent, and the message goes back to the agent.
 */
export function quoted(value: unknown): string {
  const text = String(value)
  return JSON.stringify(text.length > 64 ? `${text.slice(0, 64)}…` : text)
}

/** The base64url hash of `text` under the SD-JWT's `_sd_alg`, SHA-256 when it names none. */
export function sdHash(text: string, sdAlg: unknown): string {
  const algorithm = sdAlg === undefined ? 'sha256' : HASHES[String(sdAlg)]
  if (algorithm === undefined) throw new Error(`unsupported _sd_alg ${quoted(sdAlg)}`)
  return createHash(algorithm).update(text, 'ascii').digest('base64url')
}

/** The SD-JWT as presented, `jwt~disclosure~…~`. */
export function serialize(token: SdJwt): string {
  return `${[token.jwt, ...token.disclosures].join('~')}~`
}

/**
 * The payload with every disclosure put in place and every decoy digest
 * dropped (RFC 9901 §7.1). Refuses a disclosure the payload never points
 * to, a digest that appears twice, and a disclosure that would overwrite a
 * claim. Under the claim named `complete`, every digest must be disclosed:
 * a holder who withholds one there could drop a limit it is bound by.
 */
export function applyDisclosures(token: SdJwt, complete?: string): Record<string, unknown> {
  const sdAlg = token.payload._sd_alg
  const byDigest = new Map<string, unknown[]>()
  for (const disclosure of token.disclosures) {
    const digest = sdHash(disclosure, sdAlg)
    if (byDigest.has(digest)) throw new Error('an SD-JWT repeats a disclosure')
    const decoded = decodeJson(disclosure, 'disclosure')
    if (!Array.isArray(decoded) || (decoded.length !== 2 && decoded.length !== 3)) {
      throw new Error('a disclosure must be [salt, value] or [salt, name, value]')
    }
    if (typeof decoded[0] !== 'string') throw new Error('a disclosure salt must be a string')
    byDigest.set(digest, decoded)
  }
  const seen = new Set<string>()
  const used = new Set<string>()

  function take(digest: unknown, length: 2 | 3, strict: boolean): unknown[] | undefined {
    if (typeof digest !== 'string') throw new Error('a disclosure digest must be a string')
    if (seen.has(digest)) throw new Error('an SD-JWT points to one digest twice')
    seen.add(digest)
    const disclosure = byDigest.get(digest)
    // A digest with no disclosure is a decoy or a claim the holder withheld.
    if (disclosure === undefined) {
      if (strict) throw new Error(`an SD-JWT withholds a disclosure under ${quoted(complete)}`)
      return undefined
    }
    if (disclosure.length !== length) {
      throw new Error(
        length === 3
          ? 'an object claim needs a [salt, name, value] disclosure'
          : 'an array element needs a [salt, value] disclosure',
      )
    }
    used.add(digest)
    return disclosure
  }

  function resolve(value: unknown, strict: boolean): unknown {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const element of value) {
        if (isRecord(element) && '...' in element) {
          if (Object.keys(element).length !== 1) throw new Error('an array digest stands alone')
          const disclosure = take(element['...'], 2, strict)
          if (disclosure) out.push(resolve(disclosure[1], strict))
        } else {
          out.push(resolve(element, strict))
        }
      }
      return out
    }
    if (!isRecord(value)) return value
    const out: Record<string, unknown> = {}
    // A "__proto__" claim would set the object's prototype, not a claim.
    const place = (name: string, claim: unknown) => {
      if (name === '__proto__') throw new Error('an SD-JWT names the claim "__proto__"')
      out[name] = resolve(claim, strict || name === complete)
    }
    for (const [name, claim] of Object.entries(value)) {
      if (name !== '_sd') place(name, claim)
    }
    if (value._sd !== undefined) {
      if (!Array.isArray(value._sd)) throw new Error('"_sd" must be a list of digests')
      for (const digest of value._sd) {
        const disclosure = take(digest, 3, strict)
        if (!disclosure) continue
        const name = disclosure[1]
        if (typeof name !== 'string' || name === '_sd' || name === '...' || name === '_sd_alg') {
          throw new Error('a disclosure names a claim it may not')
        }
        if (Object.hasOwn(out, name))
          throw new Error(`a disclosure overwrites the claim ${quoted(name)}`)
        place(name, disclosure[2])
      }
    }
    return out
  }

  const claims = resolve(token.payload, false) as Record<string, unknown>
  delete claims._sd_alg
  if (used.size !== byDigest.size) throw new Error('an SD-JWT carries a disclosure it never uses')
  return claims
}

/**
 * Verifies a delegation chain and returns each hop, root first. The root
 * must verify under `rootKeys`; each later hop under the `cnf.jwk` the hop
 * before it names, and it must carry the hash of that hop.
 */
export function verifyChain(tokens: SdJwt[], rootKeys: readonly KeyObject[]): VerifiedHop[] {
  const [root, ...rest] = tokens
  if (root === undefined) throw new Error('the mandate has no SD-JWT')
  if (!rootKeys.some((key) => signatureVerifies(root, key))) {
    throw new Error("the mandate's signature does not verify under any trusted key")
  }
  const hops: VerifiedHop[] = [{ token: root, claims: applyDisclosures(root, MANDATE_CLAIM) }]
  for (const token of rest) {
    const previous = hops[hops.length - 1] as VerifiedHop
    const typ = token.header.typ
    const terminal = TERMINAL_TYP.includes(String(typ))
    if (!terminal && !INTERMEDIATE_TYP.includes(String(typ))) {
      throw new Error(`a delegated mandate has the wrong typ ${quoted(typ)}`)
    }
    const next = confirmationKey(previous.claims)
    if (next === undefined) throw new Error('a mandate was delegated by a hop that names no key')
    if (!signatureVerifies(token, next)) {
      throw new Error("a delegated mandate's signature does not verify under the key it was given")
    }
    const claims = applyDisclosures(token, MANDATE_CLAIM)
    const sdBound = 'sd_hash' in claims
    if (sdBound === 'issuer_jwt_hash' in claims) {
      throw new Error('a delegated mandate needs exactly one of sd_hash and issuer_jwt_hash')
    }
    const sdAlg = token.payload._sd_alg
    const expected = sdBound
      ? sdHash(serialize(previous.token), sdAlg)
      : sdHash(previous.token.jwt, sdAlg)
    if ((sdBound ? claims.sd_hash : claims.issuer_jwt_hash) !== expected) {
      throw new Error('a delegated mandate is not bound to the mandate before it')
    }
    if (typeof claims.iat !== 'number') throw new Error('a delegated mandate needs "iat"')
    const namesKey = confirmationKey(claims) !== undefined
    if (terminal === namesKey) {
      throw new Error(
        terminal
          ? 'a final delegated mandate must not name another key'
          : 'an intermediate delegated mandate must name the next key',
      )
    }
    hops.push({ token, claims })
  }
  return hops
}

/** The `cnf.jwk` a hop names, in its delegated payload or at its top level. */
function confirmationKey(claims: Record<string, unknown>): KeyObject | undefined {
  const items = Array.isArray(claims.delegate_payload) ? claims.delegate_payload : []
  for (const holder of [...items, claims]) {
    if (isRecord(holder) && isRecord(holder.cnf) && holder.cnf.jwk !== undefined) {
      return publicKeyOf(holder.cnf.jwk)
    }
  }
  return undefined
}

function decodeObject(segment: string, what: string): Record<string, unknown> {
  const value = decodeJson(segment, what)
  if (!isRecord(value)) throw new Error(`the ${what} must be a JSON object`)
  return value
}

function decodeJson(segment: string, what: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error(`the ${what} is not base64url`)
  try {
    return JSON.parse(fromBase64url(segment).toString('utf8'))
  } catch (cause) {
    throw new Error(`the ${what} is not JSON`, { cause })
  }
}

function fromBase64url(segment: string): Buffer {
  return Buffer.from(segment, 'base64url')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
