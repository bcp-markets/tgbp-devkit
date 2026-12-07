/**
 * verifyTrustFeed against a locally signed feed: a good feed passes, and a forged
 * signature, a wrong address, an expired or swapped document, a foreign JWKS and a
 * withheld attestation each fail with a reason.
 */
import { beforeAll, describe, expect, it } from 'vitest'

import { TRUST_FEED_MANIFEST_URL, verifyTrustFeed } from '../src/index.js'

const ISSUER = 'https://api.tgbp.io'
const JWKS_URL = `${ISSUER}/.well-known/tgbp-trust-feed-jwks.json`
const ATTESTATION_URL = `${ISSUER}/api/v1/public/reserves/tgbp/attestation`
const KID = 'tgbp-trust-feed-production-test'
const NOW = new Date('2026-12-07T22:01:00.000Z')
const BASE_ADDRESS = '0x27f6c8289550fCE67f6B50BeD1F519966aFE5287'
const SOLANA_MINT = 'TGBPmint1111111111111111111111111111111111'

const MANIFEST_TYP = 'tgbp-agent-manifest+jws'
const ATTESTATION_TYP = 'tgbp-reserves-attestation+jws'

interface Jws {
  protected: string
  payload: string
  signature: string
}

let privateKey: CryptoKey
let publicJwk: JsonWebKey

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  privateKey = pair.privateKey
  publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
})

function b64url(bytes: Uint8Array | string): string {
  const raw = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes
  return Buffer.from(raw).toString('base64url')
}

async function sign(payload: Record<string, unknown>, typ: string): Promise<Jws> {
  const protectedB64 = b64url(JSON.stringify({ alg: 'EdDSA', kid: KID, typ }))
  const payloadB64 = b64url(JSON.stringify(payload))
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    privateKey,
    new TextEncoder().encode(`${protectedB64}.${payloadB64}`),
  )
  return {
    protected: protectedB64,
    payload: payloadB64,
    signature: b64url(new Uint8Array(signature)),
  }
}

function manifestPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'tgbp.agent-manifest',
    version: 1,
    issuer: ISSUER,
    signed_at: '2026-12-07T22:00:00.000Z',
    expires_at: '2026-12-07T23:00:00.000Z',
    token: {
      symbol: 'tGBP',
      contracts: [
        {
          chain: 'base',
          chain_type: 'evm',
          network: 'mainnet',
          address: BASE_ADDRESS,
          decimals: 18,
        },
        {
          chain: 'solana',
          chain_type: 'solana',
          network: 'mainnet',
          address: SOLANA_MINT,
          decimals: 9,
        },
      ],
    },
    reserves_attestation_url: ATTESTATION_URL,
    jwks_url: JWKS_URL,
    x402: { facilitator_url: 'https://facilitator.example', schemes: ['exact'] },
    ...overrides,
  }
}

function attestationPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'tgbp.reserves-attestation',
    version: 1,
    issuer: ISSUER,
    token: 'tGBP',
    status: 'published',
    signed_at: '2026-12-07T22:00:00.000Z',
    expires_at: '2026-12-07T22:05:00.000Z',
    reserves_gbp: '19860724.41',
    reserves_as_of: '2026-12-07',
    supply: '19500000.00',
    supply_as_of: '2026-12-07T21:59:00.000Z',
    withheld: [],
    ...overrides,
  }
}

/** A fetch that serves the three documents by URL and 404s anything else. */
function feed(docs: { manifest: unknown; attestation: unknown; jwks?: unknown }): typeof fetch {
  const routes: Record<string, unknown> = {
    [TRUST_FEED_MANIFEST_URL]: docs.manifest,
    [JWKS_URL]: docs.jwks ?? { keys: [{ ...publicJwk, kid: KID, alg: 'EdDSA', use: 'sig' }] },
    [ATTESTATION_URL]: docs.attestation,
  }
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const body = routes[url]
    return body === undefined ? new Response('not found', { status: 404 }) : Response.json(body)
  }) as typeof fetch
}

async function goodFeed(): Promise<{ manifest: Jws; attestation: Jws }> {
  return {
    manifest: await sign(manifestPayload(), MANIFEST_TYP),
    attestation: await sign(attestationPayload(), ATTESTATION_TYP),
  }
}

const verify = (fetchFn: typeof fetch, chain = 'base', tokenAddress = BASE_ADDRESS) =>
  verifyTrustFeed({ chain, tokenAddress, fetch: fetchFn, now: () => NOW })

describe('verifyTrustFeed', () => {
  it('passes a good feed and returns both documents', async () => {
    const result = await verify(feed(await goodFeed()))
    expect(result.reasons).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.manifest?.issuer).toBe(ISSUER)
    expect(result.attestation?.reserves_gbp).toBe('19860724.41')
  })

  it('matches an EVM address in any case, and a Solana mint exactly', async () => {
    const docs = await goodFeed()
    expect((await verify(feed(docs), 'base', BASE_ADDRESS.toLowerCase())).ok).toBe(true)
    expect((await verify(feed(docs), 'solana', SOLANA_MINT)).ok).toBe(true)
    const wrongCase = await verify(feed(docs), 'solana', SOLANA_MINT.toLowerCase())
    expect(wrongCase.ok).toBe(false)
  })

  it('fails a manifest whose payload was altered after signing', async () => {
    const docs = await goodFeed()
    const forged = manifestPayload({
      token: {
        symbol: 'tGBP',
        contracts: [
          {
            chain: 'base',
            chain_type: 'evm',
            network: 'mainnet',
            address: `0x${'ab'.repeat(20)}`,
            decimals: 18,
          },
        ],
      },
    })
    const manifest = { ...docs.manifest, payload: b64url(JSON.stringify(forged)) }
    const result = await verify(feed({ ...docs, manifest }), 'base', `0x${'ab'.repeat(20)}`)
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual(['manifest: signature does not verify against the JWKS'])
    expect(result.manifest).toBeUndefined()
  })

  it('fails an attestation whose figures were altered after signing', async () => {
    const docs = await goodFeed()
    const forged = b64url(JSON.stringify(attestationPayload({ reserves_gbp: '99999999.99' })))
    const result = await verify(
      feed({ ...docs, attestation: { ...docs.attestation, payload: forged } }),
    )
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual(['attestation: signature does not verify against the JWKS'])
    expect(result.attestation).toBeUndefined()
  })

  it('fails a token address the manifest does not name', async () => {
    const other = `0x${'12'.repeat(20)}`
    const result = await verify(feed(await goodFeed()), 'base', other)
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual([
      `token address ${other} is not tGBP on base: the manifest names ${BASE_ADDRESS}`,
    ])
  })

  it('fails a chain the manifest does not name', async () => {
    const result = await verify(feed(await goodFeed()), 'arbitrum', BASE_ADDRESS)
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual(['manifest: names no tGBP contract on arbitrum'])
  })

  it('fails an expired manifest and an expired attestation', async () => {
    const docs = await goodFeed()
    const later = await verifyTrustFeed({
      chain: 'base',
      tokenAddress: BASE_ADDRESS,
      fetch: feed(docs),
      now: () => new Date('2026-12-07T23:00:00.000Z'),
    })
    expect(later.ok).toBe(false)
    expect(later.reasons).toEqual([
      'manifest: expired at 2026-12-07T23:00:00.000Z',
      'attestation: expired at 2026-12-07T22:05:00.000Z',
    ])
  })

  it('refuses an attestation served as the manifest', async () => {
    const docs = await goodFeed()
    const result = await verify(feed({ ...docs, manifest: docs.attestation }))
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual([
      'manifest: jwks_url is not on the issuer origin https://api.tgbp.io',
    ])
    // Even carrying a manifest's URLs, the attestation's typ gives it away.
    const swapped = await sign(manifestPayload(), ATTESTATION_TYP)
    const typed = await verify(feed({ ...docs, manifest: swapped }))
    expect(typed.ok).toBe(false)
    expect(typed.reasons).toEqual([`manifest: typ is ${ATTESTATION_TYP}, not ${MANIFEST_TYP}`])
  })

  it('refuses a jwks_url on a foreign origin without fetching it', async () => {
    const docs = await goodFeed()
    const foreign = 'https://evil.example/.well-known/tgbp-trust-feed-jwks.json'
    const manifest = await sign(manifestPayload({ jwks_url: foreign }), MANIFEST_TYP)
    const fetched: string[] = []
    const base = feed({ ...docs, manifest })
    const spy = (async (input: string | URL | Request, init?: RequestInit) => {
      fetched.push(String(input))
      return base(input, init)
    }) as typeof fetch
    const result = await verify(spy)
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual([
      'manifest: jwks_url is not on the issuer origin https://api.tgbp.io',
    ])
    expect(fetched).toEqual([TRUST_FEED_MANIFEST_URL])
  })

  it('refuses a manifest fetched from an origin other than its issuer', async () => {
    const docs = await goodFeed()
    const result = await verifyTrustFeed({
      chain: 'base',
      tokenAddress: BASE_ADDRESS,
      baseUrl: 'https://sandbox.tgbp.io',
      fetch: async () => Response.json(docs.manifest),
      now: () => NOW,
    })
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual([
      'manifest: fetched from https://sandbox.tgbp.io/.well-known/tgbp-agent-manifest.json, but its issuer is https://api.tgbp.io',
    ])
  })

  it('returns a verified withheld attestation with ok false', async () => {
    const docs = await goodFeed()
    const attestation = await sign(
      attestationPayload({
        status: 'withheld',
        reserves_gbp: null,
        reserves_as_of: null,
        supply: null,
        supply_as_of: null,
        withheld: ['reserves'],
      }),
      ATTESTATION_TYP,
    )
    const result = await verify(feed({ ...docs, attestation }))
    expect(result.ok).toBe(false)
    expect(result.reasons).toEqual([
      'attestation: withheld (reserves), so no reserve figure is vouched for',
    ])
    expect(result.attestation?.status).toBe('withheld')
    expect(result.attestation?.withheld).toEqual(['reserves'])
  })

  it('returns a fetch failure as a reason rather than throwing', async () => {
    const result = await verifyTrustFeed({
      chain: 'base',
      tokenAddress: BASE_ADDRESS,
      fetch: async () => {
        throw new TypeError('network down')
      },
    })
    expect(result).toEqual({
      ok: false,
      reasons: [`manifest: could not fetch ${TRUST_FEED_MANIFEST_URL} (network down)`],
    })
  })
})
