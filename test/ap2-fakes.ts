/**
 * Makes AP2 v0.2 mandates for tests, signed with throwaway P-256 keys. The
 * shapes follow the spec's examples at ap2-protocol.org: each mandate sits in
 * `delegate_payload` behind a disclosure, and allowed merchants are
 * disclosures of their own.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'

export interface TestKey {
  privateKey: KeyObject
  /** The public key as a JWK, for `mandates.keys` or a `cnf`. */
  jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string; kid?: string }
}

export function testKey(kid?: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  return { privateKey, jwk: { kty: 'EC', crv: 'P-256', x, y, ...(kid ? { kid } : {}) } }
}

/** Marks an array element or a `delegate_payload` item as selectively disclosed. */
export function disclosed(value: unknown): { __sd: unknown } {
  return { __sd: value }
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const hash = (text: string) => createHash('sha256').update(text, 'ascii').digest('base64url')

/** A signed SD-JWT, `jwt~disclosure~…~`, with the disclosures each `disclosed()` marks. */
export function issue(
  payload: Record<string, unknown>,
  key: KeyObject,
  header: Record<string, unknown> = {},
): string {
  const disclosures: string[] = []
  const conceal = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map((element) => {
        if (element !== null && typeof element === 'object' && '__sd' in element) {
          const disclosure = b64([randomBytes(16).toString('base64url'), conceal(element.__sd)])
          disclosures.push(disclosure)
          return { '...': hash(disclosure) }
        }
        return conceal(element)
      })
    }
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([name, claim]) => [name, conceal(claim)]))
  }
  const claims = conceal(payload)
  const signingInput = `${b64({ alg: 'ES256', ...header })}.${b64(claims)}`
  const signature = sign('sha256', Buffer.from(signingInput), {
    key,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url')
  return `${[`${signingInput}.${signature}`, ...disclosures].join('~')}~`
}

/** The person's root SD-JWT around one mandate. */
export function rootMandate(mandate: Record<string, unknown>, user: TestKey): string {
  return issue({ delegate_payload: [disclosed(mandate)], _sd_alg: 'sha-256' }, user.privateKey, {
    typ: 'example+sd-jwt',
    ...(user.jwk.kid ? { kid: user.jwk.kid } : {}),
  })
}

/** A closed mandate the agent signs under the open one, joined to it by `~~`. */
export function delegate(
  open: string,
  closed: Record<string, unknown>,
  agent: TestKey,
  extra: Record<string, unknown> = {},
): string {
  const hop = issue(
    {
      delegate_payload: [disclosed(closed)],
      iat: Math.floor(Date.now() / 1000),
      aud: 'credential-provider',
      nonce: randomBytes(16).toString('hex'),
      sd_hash: hash(open),
      _sd_alg: 'sha-256',
      ...extra,
    },
    agent.privateKey,
    { typ: 'kb+sd-jwt' },
  )
  // The chain drops the closing "~" of each SD-JWT but the last.
  return `${open.slice(0, -1)}~~${hop}`
}

/** The spec's base64url hash of a mandate's SD-JWT, as `sd_hash` computes it. */
export function mandateHash(sdJwt: string): string {
  return hash(sdJwt)
}

/** Breaks a mandate's last signature without changing its length. */
export function breakSignature(mandate: string): string {
  const chained = mandate.lastIndexOf('~~')
  const last = chained === -1 ? 0 : chained + 2
  const end = mandate.indexOf('~', last)
  const jwt = mandate.slice(last, end)
  const flipped = `${jwt.slice(0, -2)}${jwt.at(-2) === 'A' ? 'B' : 'A'}${jwt.at(-1)}`
  return `${mandate.slice(0, last)}${flipped}${mandate.slice(end)}`
}

export const MERCHANT = { name: 'Demo Merchant', website: 'https://demo-merchant.example' }

/** The spec's open Payment Mandate, in pence and pounds, paying `payee`. */
export function openPayment(
  payee: string,
  agent: TestKey,
  constraints: Record<string, unknown>[] = [],
  claims: Record<string, unknown> = {},
  checkoutHash = 'no-checkout',
): Record<string, unknown> {
  return {
    vct: 'mandate.payment.open.1',
    constraints: [
      { type: 'payment.amount_range', currency: 'GBP', max: 20, min: 0 },
      { type: 'payment.allowed_payees', allowed: [disclosed({ id: payee, ...MERCHANT })] },
      { type: 'payment.reference', conditional_transaction_id: checkoutHash },
      ...constraints,
    ],
    cnf: { jwk: agent.jwk },
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  }
}

/** The spec's closed Payment Mandate, for `pence` to `payee`. */
export function closedPayment(
  payee: string,
  pence: number,
  claims: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    vct: 'mandate.payment.1',
    transaction_id: 'NivWhuqfzcvZNapvIEJ2-3tsdQLkiuIcye2g46WVgX8',
    payee: { id: payee, ...MERCHANT },
    payment_amount: { amount: pence, currency: 'GBP' },
    payment_instrument: { id: 'stub', type: 'tgbp', description: 'tGBP on Base Sepolia' },
    ...claims,
  }
}

/** The spec's open Checkout Mandate, from merchant `payee`. */
export function openCheckout(payee: string, agent: TestKey): Record<string, unknown> {
  return {
    vct: 'mandate.checkout.open.1',
    constraints: [
      {
        type: 'checkout.line_items',
        items: [
          {
            id: 'line_1',
            acceptable_items: [disclosed({ id: 'quote', title: 'One price quote' })],
            quantity: 1,
          },
        ],
      },
      { type: 'checkout.allowed_merchants', allowed: [disclosed({ id: payee, ...MERCHANT })] },
    ],
    cnf: { jwk: agent.jwk },
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  }
}

/** The spec's closed Checkout Mandate: a merchant's checkout JWT for `pence`, and its hash. */
export function closedCheckout(payee: string, pence: number, currency = 'GBP') {
  const checkout = {
    id: 'checkout_1',
    merchant: { id: payee, ...MERCHANT },
    line_items: [{ id: 'line_1', item: { id: 'quote', title: 'One price quote' }, quantity: 1 }],
    status: 'ready_for_complete',
    currency,
    totals: [
      { type: 'subtotal', amount: pence },
      { type: 'total', amount: pence },
    ],
    links: [],
  }
  // The merchant's signature is not checked by the kit, so any three parts do.
  const checkoutJwt = `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64(checkout)}.${b64('merchant')}`
  return { vct: 'mandate.checkout.1', checkout_jwt: checkoutJwt, checkout_hash: hash(checkoutJwt) }
}
