/**
 * A fake tGBP credential issuer for tests: an Ed25519 key that signs agent credentials shaped as
 * the tGBP API issues them, and a `fetch` that answers its JWKS, status and revocation list.
 */
export const ISSUER = 'https://sandbox.tgbp.io'
export const CREDENTIAL_ID = '6f1c2a4e-3b5d-4c7e-9f80-1a2b3c4d5e6f'
export const AGENT_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const KID = 'test-issuer-key'

export interface FakeIssuer {
  jwks: { keys: Record<string, unknown>[] }
  /** Signs a credential; `overrides` replace payload claims, `header` header fields. */
  sign(
    overrides?: Record<string, unknown>,
    header?: Record<string, unknown>,
    id?: string,
  ): Promise<string>
  /** Answers the issuer's routes from `state`; anything else is a 404. */
  fetch: typeof fetch & { calls: string[] }
  state: {
    revoked: Set<string>
    expired: Set<string>
    /** A status code the issuer answers every request with, or a thrown error for `'down'`. */
    outage?: number | 'down'
  }
}

export async function fakeIssuer(now = () => Date.now()): Promise<FakeIssuer> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const jwks = {
    keys: [{ kty: 'OKP', crv: 'Ed25519', x: publicJwk.x, kid: KID, alg: 'EdDSA', use: 'sig' }],
  }
  const state: FakeIssuer['state'] = { revoked: new Set(), expired: new Set() }

  async function sign(
    overrides: Record<string, unknown> = {},
    header: Record<string, unknown> = {},
    id = CREDENTIAL_ID,
  ): Promise<string> {
    const seconds = Math.floor(now() / 1000)
    const payload = {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      id: `urn:uuid:${id}`,
      type: ['VerifiableCredential', 'TgbpAgentCredential'],
      iss: ISSUER,
      issuer: ISSUER,
      sub: 'urn:ietf:params:oauth:jwk-thumbprint:sha-256:agent',
      jti: id,
      iat: seconds - 60,
      nbf: seconds - 60,
      exp: seconds + 90 * 86_400,
      credentialStatus: {
        id: `${ISSUER}/api/v1/public/agent-credentials/${id}/status`,
        type: 'TgbpAgentCredentialStatus',
      },
      cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', x: 'agent' } },
      credentialSubject: {
        id: 'urn:ietf:params:oauth:jwk-thumbprint:sha-256:agent',
        agent: { id: 'agent-1', name: 'test agent' },
        principal: { type: 'tGBPClient', id: 'client-1', name: 'Test Client', kyb: 'approved' },
        wallets: [{ chain: 'base-sepolia', address: AGENT_WALLET.toLowerCase() }],
        limits: { currency: 'GBP', perPayment: '250.00', daily: '1000.00', chains: ['base'] },
      },
      ...overrides,
    }
    const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)))
    const input = `${encode({ alg: 'EdDSA', typ: 'vc+jwt', kid: KID, ...header })}.${encode(payload)}`
    const signature = await crypto.subtle.sign(
      { name: 'Ed25519' },
      pair.privateKey,
      new TextEncoder().encode(input),
    )
    return `${input}.${base64Url(new Uint8Array(signature))}`
  }

  const calls: string[] = []
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input : input.url,
    )
    calls.push(url.pathname)
    if (state.outage === 'down') throw new TypeError('fetch failed')
    if (state.outage !== undefined) return Response.json({}, { status: state.outage })
    if (url.origin !== ISSUER) return Response.json({}, { status: 404 })
    if (url.pathname === '/.well-known/jwks.json') return Response.json(jwks)
    if (url.pathname === '/api/v1/public/agent-credentials/revoked') {
      return Response.json({
        success: true,
        data: { revoked: [...state.revoked], generated_at: new Date(now()).toISOString() },
      })
    }
    const match = /^\/api\/v1\/public\/agent-credentials\/([^/]+)\/status$/.exec(url.pathname)
    if (match?.[1] === CREDENTIAL_ID) {
      const revoked = state.revoked.has(CREDENTIAL_ID)
      const expired = state.expired.has(CREDENTIAL_ID)
      const status = revoked ? 'revoked' : expired ? 'expired' : 'active'
      return Response.json({
        success: true,
        data: {
          credential_id: CREDENTIAL_ID,
          status,
          valid: status === 'active',
          valid_until: new Date(now() + 86_400_000).toISOString(),
          revoked_at: revoked ? '2026-10-21T12:00:00.000Z' : null,
          checked_at: new Date(now()).toISOString(),
        },
      })
    }
    return Response.json({ error: 'not_found' }, { status: 404 })
  }) as FakeIssuer['fetch']
  fetchFn.calls = calls

  return { jwks, sign, fetch: fetchFn, state }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}
