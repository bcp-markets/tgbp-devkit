/**
 * The x402 facilitator's rules: who may ask it to verify or settle, which
 * payments it takes, where it keeps settlements that are still pending, and
 * when it warns that its gas key is running low. The Durable Object in
 * `index.ts` holds the signer and runs one settlement at a time.
 */
import {
  PENDING_SETTLEMENT_TTL_MS,
  type PendingSettlementStore,
  x402Facilitator,
} from '@x402/core/facilitator'
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import type { FacilitatorEvmSigner } from '@x402/evm'
import { ExactEvmScheme } from '@x402/evm/exact/facilitator'
import { UptoEvmScheme } from '@x402/evm/upto/facilitator'
import { type Address, bytesToHex, formatEther, getAddress, isAddress } from 'viem'

import { AGENT_CREDENTIAL_EXTENSION } from '../../src/agent/credential.js'
import type { EvmTokenDeployment } from '../../src/registry/index.js'
import { Erc7710FacilitatorScheme } from '../../src/x402/session-key.js'
import { x402Network } from '../../src/x402/token.js'
import { BATCH_SCHEME, TgbpBatchSettlementScheme } from './batch.js'
import type { CredentialChecker } from './credential.js'

/**
 * `@x402/extensions`' `EIP2612_GAS_SPONSORING`. Importing that package pulls
 * Node built-ins into the Worker; `@x402/evm` carries its own copy of the code.
 */
export const EIP2612_GAS_SPONSORING = { key: 'eip2612GasSponsoring' } as const

/** The schemes the facilitator registers. */
export const SCHEMES = ['exact', 'upto', BATCH_SCHEME] as const

/** Where a seller lists its batch-settlement payments not yet settled on chain. */
export const UNSETTLED_PATH = '/batch-settlement/unsettled'

/**
 * A pending settlement is retried by its tx hash for this long, and a settled
 * payment is remembered for as long; the x402 in-memory store's TTL.
 */
export const PENDING_TTL_MS = PENDING_SETTLEMENT_TTL_MS

/** A low-gas alert repeats at most this often while the balance stays low. */
export const ALERT_INTERVAL_MS = 6 * 60 * 60 * 1000

const MAX_BODY_BYTES = 16 * 1024

/** The subset of Durable Object storage the facilitator uses. */
export interface FacilitatorStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

/** Thrown when a secret the facilitator needs is not set; answered with 503. */
export class NotConfigured extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotConfigured'
  }
}

/** Thrown by `serialize` when too many settlements are waiting; answered with 503. */
export class Busy extends Error {
  constructor() {
    super('too many settlements are waiting')
    this.name = 'Busy'
  }
}

export type Facilitator = Pick<x402Facilitator, 'getSupported' | 'verify' | 'settle'>

/**
 * The x402 reference facilitator with the `exact`, `upto` and
 * `batch-settlement` schemes on the token's chain only, `exact` with the `erc7710` method that
 * session keys pay through (testnets only), and the
 * `eip2612GasSponsoring` extension, which lets a payer with no ETH sign a
 * permit that the settlement submits for them. `exact` simulates before it
 * broadcasts, so a retry of a settled payment, whose Permit2 nonce is used,
 * fails before it spends gas. `batch` keeps vouchers for sellers when it was
 * built with an authorizer; the default serves self-managed sellers only.
 */
export function createTgbpFacilitator(
  signer: FacilitatorEvmSigner,
  token: EvmTokenDeployment,
  pendingSettlementStore: PendingSettlementStore,
  batch: TgbpBatchSettlementScheme = new TgbpBatchSettlementScheme(
    signer as ConstructorParameters<typeof TgbpBatchSettlementScheme>[0],
    pendingSettlementStore,
  ),
): x402Facilitator {
  const network = x402Network(token)
  const exact = new ExactEvmScheme(signer, { pendingSettlementStore, simulateInSettle: true })
  return new x402Facilitator()
    .register(
      network,
      // Session keys (ERC-7715/7710 Drafts) settle on testnets only.
      token.network === 'testnet'
        ? new Erc7710FacilitatorScheme(signer, exact, token.address, pendingSettlementStore)
        : exact,
    )
    .register(network, new UptoEvmScheme(signer, { pendingSettlementStore }))
    .register(network, batch)
    .registerExtension(EIP2612_GAS_SPONSORING)
}

export interface HandleDeps {
  /** Builds the facilitator on first use; throws `NotConfigured` without its secrets. */
  facilitator: () => Promise<Facilitator>
  /** The bearer token `/verify` and `/settle` require. Unset, they answer 503. */
  authToken: string | undefined
  token: EvmTokenDeployment
  /** Runs settlements one at a time, so the gas key's nonces never race. */
  serialize: <T>(run: () => Promise<T>) => Promise<T>
  /** Successful settlements, so a retry of a settled payment gets the same success back. */
  settled: SettledPayments
  /** A seller's unsettled batch-settlement payments; unset when the facilitator keeps no vouchers. */
  unsettled?: (payTo: string) => Promise<unknown>
  /** Checks the agent credential a payment carries in `extensions.tgbpAgentCredential`. */
  credentials: CredentialChecker
}

/** Successful settlements by payment, the hex SHA-256 of the payment payload's JSON. */
export interface SettledPayments {
  get(key: string): Promise<SettleResponse | undefined>
  set(key: string, result: SettleResponse): Promise<void>
  /** Marks a credentialed payment whose credential passed, for as long as a settlement may be pending. */
  admit(key: string): Promise<void>
  admitted(key: string): Promise<boolean>
}

/**
 * Answers the x402 facilitator API: `GET /supported` for anyone, and
 * `POST /verify` and `POST /settle` for callers holding the bearer token, so
 * no one else can spend the gas key's ETH. It takes tGBP on its own chain only.
 */
export async function handle(request: Request, deps: HandleDeps): Promise<Response> {
  const url = new URL(request.url)
  const { pathname } = url
  const action = pathname === '/verify' ? 'verify' : pathname === '/settle' ? 'settle' : undefined
  if (pathname === UNSETTLED_PATH) return unsettled(request, url, deps)
  if (pathname === '/supported') {
    if (request.method !== 'GET') return json(405, { error: 'use GET' }, { allow: 'GET' })
  } else if (action === undefined) {
    return json(404, { error: 'not found' })
  } else if (request.method !== 'POST') {
    return json(405, { error: 'use POST' }, { allow: 'POST' })
  } else if (deps.authToken === undefined || deps.authToken === '') {
    return json(503, { error: 'the facilitator is not configured' })
  } else if (!(await authorized(request, deps.authToken))) {
    return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' })
  }

  try {
    const facilitator = await deps.facilitator()
    if (action === undefined) return json(200, facilitator.getSupported())

    const body = await readBody(request)
    if (!body) {
      return json(400, { error: 'send JSON with paymentPayload and paymentRequirements' })
    }
    const { paymentPayload, paymentRequirements } = body
    const supported = facilitator.getSupported()
    // The claim authorizer, advertised only with FACILITATOR_AUTHORIZER_KEY set, holds nothing either.
    const authorizers = supported.kinds.flatMap((kind) =>
      typeof kind.extra?.receiverAuthorizer === 'string' ? [kind.extra.receiverAuthorizer] : [],
    )
    const signers = [...Object.values(supported.signers).flat(), ...authorizers]
    const refusal = refuse(paymentRequirements, deps.token, signers)
    const credential = paymentPayload.extensions?.[AGENT_CREDENTIAL_EXTENSION]
    // The credential is checked before the scheme runs, so a refused payment reserves nothing.
    // The payer is the one the payment names; verify and settle check it against the signature.
    const payer =
      credential === undefined ? undefined : namedPayer(paymentPayload.payload, paymentRequirements)
    const verdict =
      credential === undefined || refusal
        ? undefined
        : await checkCredential(deps, credential, payer, action)
    if (action === 'verify') {
      if (refusal) return json(200, { isValid: false, invalidReason: refusal })
      if (verdict && !verdict.ok) {
        return json(200, { isValid: false, invalidReason: verdict.reason, payer })
      }
      return json(200, redact(await facilitator.verify(paymentPayload, paymentRequirements)))
    }
    const settleRefusal = (errorReason: string, payer?: string) =>
      json(200, {
        success: false,
        errorReason,
        transaction: '',
        network: paymentRequirements.network,
        ...(payer ? { payer } : {}),
      })
    if (refusal) return settleRefusal(refusal)
    const batch = paymentRequirements.scheme === BATCH_SCHEME
    const key = bytesToHex(await digest(JSON.stringify(paymentPayload)))
    let checked = 'uncredentialed'
    if (verdict?.ok) {
      // Admitted before the scheme runs: a retry may find it broadcast and not yet confirmed.
      await deps.settled.admit(key)
      checked = verdict.id
    } else if (verdict) {
      // A retry of a payment that settled gets its success back, even from an agent revoked since.
      const done = batch ? undefined : await deps.settled.get(key)
      if (done) {
        logSettlement(paymentRequirements, done, true, 'checked-when-first-settled')
        return json(200, redact(done))
      }
      // One admitted while its credential was good may be on chain; the scheme finds it, or
      // refuses the repeat. Any other refused credential never reaches the scheme.
      if (!(await deps.settled.admitted(key))) return settleRefusal(verdict.reason, payer)
      checked = 'checked-when-first-settled'
    }
    if (batch) {
      // No settled-payment cache: the voucher watermark refuses a repeat, as the spec requires.
      // Only a chain write waits in the queue; a voucher commit touches storage alone.
      const run = () => facilitator.settle(paymentPayload, paymentRequirements)
      const result = writesChain(paymentPayload, paymentRequirements)
        ? await deps.serialize(run)
        : await run()
      logSettlement(paymentRequirements, result, false, checked)
      return json(200, redact(result))
    }
    const { result, cached } = await deps.serialize(async () => {
      const done = await deps.settled.get(key)
      if (done) return { result: done, cached: true }
      const fresh = await facilitator.settle(paymentPayload, paymentRequirements)
      if (fresh.success) await deps.settled.set(key, fresh)
      return { result: fresh, cached: false }
    })
    logSettlement(paymentRequirements, result, cached, checked)
    return json(200, redact(result))
  } catch (error) {
    if (error instanceof NotConfigured) {
      console.error('facilitator not configured', error.message)
      return json(503, { error: 'the facilitator is not configured' })
    }
    if (error instanceof Busy) {
      return json(503, { error: 'the facilitator is busy; nothing was settled' })
    }
    console.error(`facilitator ${action ?? 'supported'} failed`, describeError(error))
    return json(500, { error: `${action ?? 'supported'} failed` })
  }
}

/**
 * A batch-settlement settle that may send a transaction. Only a managed voucher
 * commit, or a managed deposit's cancel, touches storage alone; any other
 * payload, even one marked cancel, goes to the library and may write to the chain.
 */
function writesChain(paymentPayload: PaymentPayload, requirements: PaymentRequirements): boolean {
  if (requirements.extra?.voucherManager !== 'facilitator') return true
  const inner = (paymentPayload.payload ?? {}) as { type?: unknown; cancel?: unknown }
  return !(inner.type === 'voucher' || (inner.type === 'deposit' && inner.cancel === true))
}

/** `GET /batch-settlement/unsettled?payTo=0x…`: the seller's payments not yet settled, for the bearer token only. */
async function unsettled(request: Request, url: URL, deps: HandleDeps): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'use GET' }, { allow: 'GET' })
  if (deps.authToken === undefined || deps.authToken === '') {
    return json(503, { error: 'the facilitator is not configured' })
  }
  if (!(await authorized(request, deps.authToken))) {
    return json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' })
  }
  if (!deps.unsettled) return json(404, { error: 'this facilitator keeps no vouchers' })
  const payTo = url.searchParams.get('payTo') ?? ''
  if (!isAddress(payTo)) return json(400, { error: 'send ?payTo=<seller address>' })
  try {
    return json(200, await deps.unsettled(payTo))
  } catch (error) {
    console.error('unsettled failed', describeError(error))
    return json(500, { error: 'unsettled failed' })
  }
}

/** Why the facilitator will not take these requirements, or undefined if it will. */
export function refuse(
  requirements: PaymentRequirements,
  token: EvmTokenDeployment,
  signers: readonly string[],
): string | undefined {
  if (requirements.network !== x402Network(token)) return 'invalid_network'
  if (!(SCHEMES as readonly string[]).includes(requirements.scheme)) return 'unsupported_scheme'
  if (
    typeof requirements.asset !== 'string' ||
    !isAddress(requirements.asset) ||
    getAddress(requirements.asset) !== getAddress(token.address)
  ) {
    return 'unsupported_asset'
  }
  // Paying the gas key or the claim authorizer would mix tGBP into a key that must hold none.
  const { payTo } = requirements
  if (
    typeof payTo !== 'string' ||
    !isAddress(payTo) ||
    signers.some((signer) => isAddress(signer) && getAddress(signer) === getAddress(payTo))
  ) {
    return 'invalid_pay_to'
  }
  return undefined
}

/**
 * The wallet a payment says pays, read where its scheme reads it: a batch channel's payer, or the
 * `from` of an EIP-3009 or Permit2 authorization or a session key's delegator. Undefined when
 * those fields name different wallets, so a field the scheme ignores cannot pass for the payer.
 * Unchecked here; the scheme's verify and settle refuse a payment its signature does not bind
 * to this address.
 */
export function namedPayer(
  payload: unknown,
  requirements: PaymentRequirements,
): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const fields = payload as Record<string, unknown>
  const field = (value: unknown, key: string): unknown =>
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined
  const named =
    requirements.scheme === BATCH_SCHEME
      ? [field(fields.channelConfig, 'payer')]
      : [
          field(fields.permit2Authorization, 'from'),
          field(fields.authorization, 'from'),
          fields.delegator,
        ]
  const wallets = new Set(
    named.flatMap((value) => (typeof value === 'string' ? [value.toLowerCase()] : [])),
  )
  if (wallets.size !== 1) return undefined
  return named.find((value): value is string => typeof value === 'string')
}

/**
 * Checks the payment's agent credential and logs a refusal. A credential the facilitator cannot
 * verify refuses, so a check that fails open never lets a revoked agent through.
 */
async function checkCredential(
  deps: HandleDeps,
  credential: unknown,
  payer: string | undefined,
  action: 'verify' | 'settle',
) {
  const verdict = await deps.credentials.check(credential, payer)
  if (!verdict.ok) {
    // An issuer that cannot be read refuses every credentialed payment: an operator's problem.
    const report = verdict.reason === 'agent_credential_unverifiable' ? console.error : console.log
    report(
      'agent credential refused',
      JSON.stringify({
        action,
        reason: verdict.reason,
        credential: verdict.id,
        payer,
        detail: verdict.detail,
      }),
    )
  }
  return verdict
}

/**
 * One line per settlement outcome, for the audit trail; never the payload or its signatures.
 * `credential` is the agent credential's id, or `uncredentialed` for a payment that carried none.
 */
function logSettlement(
  requirements: PaymentRequirements,
  result: SettleResponse,
  cached: boolean,
  credential: string,
): void {
  console.log(
    'settlement',
    JSON.stringify({
      success: result.success,
      network: requirements.network,
      scheme: requirements.scheme,
      asset: requirements.asset,
      payTo: requirements.payTo,
      amount: requirements.amount,
      payer: result.payer,
      transaction: result.transaction,
      errorReason: result.errorReason,
      cached,
      credential,
    }),
  )
}

/**
 * A copy without URLs in the library's messages, and cut short: viem puts the RPC
 * URL, API key and all, in them, and may quote calldata with signatures in it.
 */
function redact<T extends Record<string, unknown>>(result: T): T {
  const copy: Record<string, unknown> = { ...result }
  for (const field of ['invalidMessage', 'errorMessage']) {
    const value = copy[field]
    if (typeof value === 'string') {
      copy[field] = value.replace(/https?:\/\/\S+/g, '<url>').slice(0, 300)
    }
  }
  return copy as T
}

/** Compares SHA-256 digests, so the comparison takes the same time for every wrong token. */
async function authorized(request: Request, token: string): Promise<boolean> {
  const header = request.headers.get('authorization') ?? ''
  const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
  const [a, b] = await Promise.all([digest(given), digest(token)])
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number)
  return diff === 0
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
}

async function readBody(
  request: Request,
): Promise<{ paymentPayload: PaymentPayload; paymentRequirements: PaymentRequirements } | null> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return null
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) return null
  try {
    const body: unknown = JSON.parse(text)
    if (typeof body !== 'object' || body === null) return null
    const { paymentPayload, paymentRequirements } = body as Record<string, unknown>
    if (!isObject(paymentPayload) || !isObject(paymentRequirements)) return null
    return {
      paymentPayload: paymentPayload as unknown as PaymentPayload,
      paymentRequirements: paymentRequirements as unknown as PaymentRequirements,
    }
  } catch {
    return null
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * x402's pending-settlement store in Durable Object storage, so a settlement
 * whose receipt timed out is found again by its tx hash after a restart, and
 * the retry cannot broadcast it twice.
 */
export class StoragePendingSettlements implements PendingSettlementStore {
  constructor(
    private readonly storage: FacilitatorStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<string | undefined> {
    const entry = await this.storage.get<{ txHash: string; at: number }>(`pending:${key}`)
    if (!entry) return undefined
    if (this.now() - entry.at > PENDING_TTL_MS) {
      await this.storage.delete(`pending:${key}`)
      return undefined
    }
    return entry.txHash
  }

  async set(key: string, txHash: string): Promise<void> {
    await this.storage.put(`pending:${key}`, { txHash, at: this.now() })
  }

  async delete(key: string): Promise<void> {
    await this.storage.delete(`pending:${key}`)
  }
}

/**
 * Successful settlements in Durable Object storage, so a retry of a payment
 * that already settled gets the same success back rather than a failure.
 */
export class StorageSettledPayments implements SettledPayments {
  constructor(
    private readonly storage: FacilitatorStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<SettleResponse | undefined> {
    const entry = await this.storage.get<{ result: SettleResponse; at: number }>(`settled:${key}`)
    if (!entry) return undefined
    if (this.now() - entry.at > PENDING_TTL_MS) {
      await this.storage.delete(`settled:${key}`)
      return undefined
    }
    return entry.result
  }

  async set(key: string, result: SettleResponse): Promise<void> {
    await this.storage.put(`settled:${key}`, { result, at: this.now() })
  }

  async admit(key: string): Promise<void> {
    await this.storage.put(`admitted:${key}`, this.now())
  }

  async admitted(key: string): Promise<boolean> {
    const at = await this.storage.get<number>(`admitted:${key}`)
    if (at === undefined) return false
    if (this.now() - at > PENDING_TTL_MS) {
      await this.storage.delete(`admitted:${key}`)
      return false
    }
    return true
  }
}

export interface GasCheckDeps {
  storage: FacilitatorStorage
  address: Address
  balance: () => Promise<bigint>
  /** Alert below this many wei. */
  threshold: bigint
  /** Sends the alert; the caller also logs it. */
  notify: (text: string) => Promise<void>
  now?: () => number
}

export type GasCheckResult = 'ok' | 'alerted' | 'already-alerted'

/**
 * Alerts when the gas key holds less ETH than the threshold: at once, then at
 * most every `ALERT_INTERVAL_MS` while it stays low. Topping it up re-arms it.
 */
export async function checkGas({
  storage,
  address,
  balance,
  threshold,
  notify,
  now = Date.now,
}: GasCheckDeps): Promise<GasCheckResult> {
  const wei = await balance()
  if (wei >= threshold) {
    await storage.delete('gas-alerted-at')
    return 'ok'
  }
  const last = await storage.get<number>('gas-alerted-at')
  if (last !== undefined && now() - last < ALERT_INTERVAL_MS) return 'already-alerted'
  await notify(
    `x402 facilitator gas key ${address} holds ${formatEther(wei)} ETH, below the ${formatEther(threshold)} ETH alert threshold. Settlements fail once it runs out.`,
  )
  await storage.put('gas-alerted-at', now())
  return 'alerted'
}

/** The error's name and short message, never a stack that could carry an RPC URL. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const short = (error as { shortMessage?: unknown }).shortMessage
    return `${error.name}: ${typeof short === 'string' ? short : error.message}`
  }
  return String(error)
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })
}
