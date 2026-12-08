/**
 * One payer makes 50 x402 payments of 1p of test tGBP to one seller on Base
 * Sepolia, through tGBP's facilitator in x402's `batch-settlement` scheme with
 * the facilitator keeping the vouchers. The payer deposits once into the
 * scheme's escrow contract; the facilitator claims all 50 payments in one
 * transaction, then sweeps them to the seller. It exits 1 if any check fails.
 *
 *   pnpm exec tsx examples/x402-batch/batch.ts --fund-from <foundry keystore account>
 *   pnpm exec tsx examples/x402-batch/batch.ts --fund-from <account> --pay-to <address>
 *   pnpm exec tsx examples/x402-batch/batch.ts --rpc http://127.0.0.1:8547 --fork-fund
 *
 * Every key is made in memory for this run and never written down: the
 * facilitator's gas key and claim authorizer, the seller's refund authorizer
 * and the payer. With `--fund-from`, `cast` sends the payer the deposit in
 * test tGBP and the gas key a little ETH from that keystore (it asks for the
 * keystore password twice), and the seller is the keystore's address unless
 * `--pay-to` names another. With `--fork-fund`, on an anvil fork, the script
 * sets those balances itself. The payer never needs ETH: it signs an EIP-2612
 * permit for Permit2, and the facilitator submits it with the deposit.
 */
import { spawn } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { parseArgs } from 'node:util'
import { x402Client, x402HTTPClient } from '@x402/core/client'
import { type FacilitatorClient, x402ResourceServer } from '@x402/core/server'
import type { PaymentPayload, PaymentRequirements, SettleResponse } from '@x402/core/types'
import { BATCH_SETTLEMENT_ADDRESS, type ClientEvmSigner, toFacilitatorEvmSigner } from '@x402/evm'
import { batchSettlementABI } from '@x402/evm/batch-settlement'
import { BatchSettlementEvmScheme as BatchClient } from '@x402/evm/batch-settlement/client'
import { BatchSettlementEvmScheme as BatchServer } from '@x402/evm/batch-settlement/server'
import { paymentMiddleware } from '@x402/express'
import { declareEip2612GasSponsoringExtension } from '@x402/extensions'
import express from 'express'
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  getAddress,
  type Hex,
  http,
  isAddress,
  isHash,
  keccak256,
  pad,
  parseEther,
  toHex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { type SellerLimits, TgbpBatchSettlementScheme } from '../../facilitator/worker/batch.js'
import { AgentCredentials, credentialIssuer } from '../../facilitator/worker/credential.js'
import {
  createTgbpFacilitator,
  type FacilitatorStorage,
  type HandleDeps,
  handle,
  StoragePendingSettlements,
} from '../../facilitator/worker/facilitator.js'
import { formatAmount } from '../../src/amount.js'
import { tgbpAbi } from '../../src/evm/abi.js'
import { getEvmToken } from '../../src/registry/index.js'
import { penceToBaseUnits, TGBP_EIP712_DOMAIN, x402Network } from '../../src/x402/token.js'

const { values } = parseArgs({
  options: {
    'fund-from': { type: 'string' },
    'pay-to': { type: 'string' },
    'fork-fund': { type: 'boolean' },
    rpc: { type: 'string', default: 'https://sepolia.base.org' },
    'deposit-pence': { type: 'string', default: '100' },
    log: { type: 'string' },
  },
})

const PAYMENTS = 50
const token = getEvmToken('base-sepolia')
const network = x402Network(token)
const price = penceToBaseUnits(1, token)
const total = price * BigInt(PAYMENTS)
const depositPence = Number(values['deposit-pence'])
const deposit = penceToBaseUnits(depositPence, token)
const GAS_FUNDING = parseEther('0.002')
const rpcUrl = values.rpc
/** tGBP's OpenZeppelin v5 ERC-7201 balances mapping, for `--fork-fund`. */
const BALANCES_SLOT = '0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00'

/** The seller's claim triggers: 50p, one hour, £1 owed per payer. */
const LIMITS: SellerLimits = {
  claimAt: penceToBaseUnits(50, token),
  claimAfterSecs: 3_600,
  maxUnsettledPerPayer: penceToBaseUnits(100, token),
}

const chain = defineChain({
  id: token.chainId,
  name: token.chain,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
})
const publicClient = createPublicClient({ chain, transport: http(rpcUrl) })
const gasKey = privateKeyToAccount(generatePrivateKey())
const authorizer = privateKeyToAccount(generatePrivateKey())
const refundKey = privateKeyToAccount(generatePrivateKey())
const payer = privateKeyToAccount(generatePrivateKey())
const gasWallet = createWalletClient({ account: gasKey, chain, transport: http(rpcUrl) })
const payerWallet = createWalletClient({ account: payer, chain, transport: http(rpcUrl) })

const runLog: string[] = []
function log(line: string): void {
  runLog.push(line)
  console.log(line)
}
function check(ok: boolean, message: string): void {
  log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}
const tx = (hash: string | undefined) => `${hash} ${token.explorerUrl}/tx/${hash}`
const pence = (units: bigint) => `${formatAmount(units, token.decimals)} tGBP`
const tgbpBalance = (owner: Address) =>
  publicClient.readContract({
    address: token.address,
    abi: tgbpAbi,
    functionName: 'balanceOf',
    args: [owner],
  })

/** Reads until `ok` holds or 60 seconds pass: a public RPC can answer from a node a block behind. */
async function settledRead<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const value = await read()
    if (ok(value) || Date.now() > deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
}

/** Runs `cast send` with these arguments and returns its receipt; cast asks for the keystore password. */
async function castSend(args: string[]): Promise<{ from: Address; transactionHash: string }> {
  // stdin and stderr stay on the terminal for the password prompt; the RPC URL stays out of `ps`.
  const child = spawn('cast', ['send', ...args, '--json'], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: { ...process.env, ETH_RPC_URL: rpcUrl },
  })
  let stdout = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  if (code !== 0) throw new Error(`cast send failed (exit ${code ?? 'signal'})`)
  const receipt = JSON.parse(stdout) as {
    status?: unknown
    from?: unknown
    transactionHash?: unknown
  }
  if (receipt.status !== '0x1') throw new Error(`the funding transaction failed: ${stdout}`)
  if (typeof receipt.from !== 'string' || !isAddress(receipt.from)) {
    throw new Error(`cast send reported no sender: ${stdout}`)
  }
  return { from: getAddress(receipt.from), transactionHash: String(receipt.transactionHash) }
}

/** Sends the payer the deposit and the gas key its ETH from the keystore; returns the keystore's address. */
async function fundFromKeystore(account: string): Promise<Address> {
  const sent = await castSend([
    token.address,
    'transfer(address,uint256)',
    payer.address,
    deposit.toString(),
    '--account',
    account,
  ])
  log(`Funded the payer with ${pence(deposit)}: ${tx(sent.transactionHash)}`)
  const gas = await castSend([
    gasKey.address,
    '--value',
    GAS_FUNDING.toString(),
    '--account',
    account,
  ])
  log(`Funded the gas key with ${GAS_FUNDING} wei: ${tx(gas.transactionHash)}`)
  await settledRead(
    () => tgbpBalance(payer.address),
    (balance) => balance === deposit,
  )
  return sent.from
}

/** On an anvil fork: gives the gas key ETH and the payer the deposit in tGBP by writing state. */
async function fundOnFork(): Promise<void> {
  const rpc = (method: string, params: unknown[]) =>
    publicClient.request({ method, params } as never) as Promise<unknown>
  await rpc('anvil_setBalance', [gasKey.address, toHex(GAS_FUNDING)])
  const slot = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [payer.address, BALANCES_SLOT]),
  )
  await rpc('anvil_setStorageAt', [token.address, slot, pad(toHex(deposit), { size: 32 })])
  if ((await tgbpBalance(payer.address)) !== deposit) {
    throw new Error('anvil_setStorageAt did not set the payer tGBP balance; is this a fork?')
  }
  log(`Fork: set the gas key to ${GAS_FUNDING} wei and the payer to ${pence(deposit)}`)
}

/** Durable Object storage, in memory, returning copies as the real one does. */
function memoryStorage(): FacilitatorStorage {
  const map = new Map<string, unknown>()
  return {
    async get<T>(key: string) {
      return structuredClone(map.get(key)) as T | undefined
    },
    async put<T>(key: string, value: T) {
      map.set(key, structuredClone(value))
    },
    async delete(key: string) {
      return map.delete(key)
    },
  }
}

/** One chain write at a time, as the Worker's Durable Object runs them. */
function queue(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(run: () => Promise<T>) => {
    const next = tail.then(run)
    tail = next.catch(() => undefined)
    return next
  }
}

/** The facilitator's own log lines, kept for the checks: one `settlement` per settle, plus claims and sweeps. */
const facilitatorLines: Record<string, Record<string, unknown>[]> = {
  settlement: [],
  'batch-claim': [],
  'batch-sweep': [],
}
const consoleLog = console.log
console.log = (...args: unknown[]) => {
  const [name, body] = args
  if (typeof name === 'string' && name in facilitatorLines && typeof body === 'string') {
    facilitatorLines[name]?.push(JSON.parse(body) as Record<string, unknown>)
    if (name === 'settlement') return
    runLog.push(`${name} ${body}`)
  }
  consoleLog(...args)
}

async function main(): Promise<void> {
  const fundFrom = values['fund-from']
  const payToArg = values['pay-to']
  if ((fundFrom === undefined) === (values['fork-fund'] !== true)) {
    throw new Error('pass --fund-from <keystore account>, or --fork-fund on an anvil fork')
  }
  if (payToArg !== undefined && !isAddress(payToArg)) throw new Error('--pay-to is not an address')
  if (deposit < total) throw new Error(`--deposit-pence must cover ${PAYMENTS} payments of 1p`)

  log(`x402 batch-settlement run on ${token.chain}, ${new Date().toISOString()}`)
  log(`Payer (fresh key): ${payer.address}`)
  log(`Facilitator gas key (fresh): ${gasKey.address}`)
  log(`Facilitator claim authorizer (fresh): ${authorizer.address}`)
  log(`Seller refund authorizer (fresh): ${refundKey.address}`)

  let payTo: Address
  if (fundFrom !== undefined) {
    const funder = await fundFromKeystore(fundFrom)
    payTo = payToArg === undefined ? funder : getAddress(payToArg)
  } else {
    await fundOnFork()
    payTo = getAddress(payToArg ?? privateKeyToAccount(generatePrivateKey()).address)
  }
  log(`Seller: ${payTo}`)

  // The facilitator, built as facilitator/worker/index.ts builds it, with in-memory storage.
  const signer = toFacilitatorEvmSigner({
    address: gasKey.address,
    readContract: (args) => publicClient.readContract(args as never),
    verifyTypedData: (args) => publicClient.verifyTypedData(args as never),
    writeContract: (args) => gasWallet.writeContract(args as never),
    sendTransaction: (args) => gasWallet.sendTransaction(args),
    waitForTransactionReceipt: (args) => publicClient.waitForTransactionReceipt(args),
    getCode: (args) => publicClient.getCode(args),
  })
  const storage = memoryStorage()
  const pending = new StoragePendingSettlements(storage)
  const wakes: number[] = []
  const batch = new TgbpBatchSettlementScheme(signer, pending, {
    authorizer,
    storage,
    token: token.address,
    limits: () => LIMITS,
    wake: async (at) => {
      wakes.push(at)
    },
  })
  const serialize = queue()
  const settled = new Map<string, SettleResponse>()
  const admitted = new Set<string>()
  const authToken = toHex(crypto.getRandomValues(new Uint8Array(16)))
  const deps: HandleDeps = {
    facilitator: async () => createTgbpFacilitator(signer, token, pending, batch),
    authToken,
    token,
    serialize,
    // The demo's payments carry no agent credential, so none is ever checked.
    credentials: new AgentCredentials(credentialIssuer(undefined, token.network === 'mainnet')),
    settled: {
      get: async (key) => settled.get(key),
      set: async (key, result) => {
        settled.set(key, result)
      },
      admit: async (key) => {
        admitted.add(key)
      },
      admitted: async (key) => admitted.has(key),
    },
    unsettled: (p) => batch.unsettled(p),
  }

  // The seller talks to the facilitator's HTTP handler in process, with its bearer token.
  const settles: SettleResponse[] = []
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const response = await handle(
      new Request(`http://facilitator.invalid${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      deps,
    )
    const json = (await response.json()) as T
    if (!response.ok) throw new Error(`facilitator ${path} answered ${response.status}`)
    return json
  }
  const facilitatorClient: FacilitatorClient = {
    getSupported: () => call('/supported'),
    verify: (paymentPayload, paymentRequirements) =>
      call('/verify', { paymentPayload, paymentRequirements }),
    settle: async (paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) => {
      const result = await call<SettleResponse>('/settle', { paymentPayload, paymentRequirements })
      settles.push(result)
      return result
    },
  }

  const resourceServer = new x402ResourceServer(facilitatorClient).register(
    network,
    new BatchServer(payTo, { voucherStoreMode: 'facilitator', refundAuthorizerSigner: refundKey }),
  )
  const app = express()
  app.use(
    paymentMiddleware(
      {
        'GET /data': {
          accepts: {
            scheme: 'batch-settlement',
            network,
            payTo,
            price: {
              asset: token.address,
              amount: price.toString(),
              extra: { ...TGBP_EIP712_DOMAIN, assetTransferMethod: 'permit2' },
            },
            maxTimeoutSeconds: 300,
          },
          description: 'One datum for 1p',
          mimeType: 'application/json',
          extensions: declareEip2612GasSponsoringExtension(),
        },
      },
      resourceServer,
    ),
  )
  let served = 0
  app.get('/data', (_req, res) => {
    served += 1
    res.json({ datum: served })
  })
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/data`

  // The payer: the library's batch-settlement client, depositing the whole amount once.
  const payerSigner: ClientEvmSigner = {
    address: payer.address,
    signTypedData: (message) => payerWallet.signTypedData({ account: payer, ...message } as never),
    readContract: (args) => publicClient.readContract(args as never),
  }
  // The payer deposits £1 (`--deposit-pence`) once, not the seller's suggested minimum. The
  // library caps a deposit at the multiplier times the 1p spend cap, so the multiplier allows it.
  const client = new x402HTTPClient(
    new x402Client()
      .register(
        network,
        new BatchClient(payerSigner, {
          depositPolicy: { depositMultiplier: depositPence },
          depositStrategy: () => deposit,
        }),
      )
      .setSpendControls({
        allowedAssets: [{ network, asset: token.address, maxAmountPerPayment: price.toString() }],
      }),
  )

  async function payOnce(): Promise<{ status: number; settle: SettleResponse | undefined }> {
    const offer = await fetch(url)
    if (offer.status !== 402) throw new Error(`expected 402, got ${offer.status}`)
    const text = await offer.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    const required = client.getPaymentRequiredResponse((name) => offer.headers.get(name), body)
    const payload = await client.createPaymentPayload(required)
    const paid = await fetch(url, { headers: client.encodePaymentSignatureHeader(payload) })
    await paid.text()
    const { settleResponse } = await client.processPaymentResult(
      payload,
      (name) => paid.headers.get(name),
      paid.status,
    )
    return { status: paid.status, settle: settleResponse }
  }

  const payerBefore = await tgbpBalance(payer.address)
  const sellerBefore = await tgbpBalance(payTo)
  try {
    let ok = 0
    for (let i = 1; i <= PAYMENTS; i++) {
      const { status, settle } = await payOnce()
      if (status === 200 && settle?.success) ok += 1
      else {
        log(`Payment ${i} failed: HTTP ${status} ${JSON.stringify(settle ?? {})}`)
        break
      }
      if (i === 1) log(`Deposit (payment 1): ${tx(settle.transaction)}`)
    }
    check(ok === PAYMENTS, `${ok} of ${PAYMENTS} payments of 1p were served`)
    if (ok !== PAYMENTS) return

    const deposits = settles.filter((s) => s.success && s.transaction !== '')
    check(
      deposits.length === 1,
      `exactly one payment sent a transaction (the deposit): ${deposits.length}`,
    )
    const depositHash = deposits[0]?.transaction
    const payerAfter = await settledRead(
      () => tgbpBalance(payer.address),
      (balance) => payerBefore - balance === deposit,
    )
    check(
      payerBefore - payerAfter === deposit,
      `the payer moved ${pence(deposit)} into escrow, once`,
    )
    check(
      (await publicClient.getTransactionCount({ address: payer.address })) === 0,
      'the payer sent no transaction itself: the facilitator submitted its permit with the deposit',
    )
    const due = wakes.at(-1)
    check(
      due !== undefined && due <= Date.now(),
      'after the 50th payment the facilitator asked to run now',
    )

    const next = await batch.claimDue(serialize, network)
    log(
      `claimDue returned ${next === undefined ? 'nothing waiting' : new Date(next).toISOString()}`,
    )

    const claims = facilitatorLines['batch-claim'] ?? []
    const claim = claims[0]
    check(claims.length === 1, `the facilitator sent ${claims.length} claim transaction(s)`)
    check(
      claim?.success === true,
      `the claim succeeded${claim?.errorReason ? `: ${claim.errorReason}` : ''}`,
    )
    check(claim?.amount === total.toString(), `the claim covered ${PAYMENTS}p: ${claim?.amount}`)
    const claimHash = typeof claim?.transaction === 'string' ? claim.transaction : ''
    const channelId = (claim?.channels as Hex[] | undefined)?.[0]
    check(
      (claim?.channels as unknown[] | undefined)?.length === 1,
      'the claim covered the one channel',
    )
    if (channelId) {
      const [balance, totalClaimed] = await settledRead(
        () =>
          publicClient.readContract({
            address: BATCH_SETTLEMENT_ADDRESS,
            abi: batchSettlementABI,
            functionName: 'channels',
            args: [channelId],
          }),
        ([, claimed]) => claimed === total,
      )
      log(`Channel ${channelId}: balance ${pence(balance)}, totalClaimed ${pence(totalClaimed)}`)
      check(totalClaimed === total, `on chain the channel's totalClaimed is ${PAYMENTS}p`)
    }

    const sweeps = facilitatorLines['batch-sweep'] ?? []
    const sweep = sweeps[0]
    check(
      sweeps.length === 1 && sweep?.success === true,
      'the facilitator swept the claim to the seller',
    )
    const sweepHash = typeof sweep?.transaction === 'string' ? sweep.transaction : ''
    const sellerAfter = await settledRead(
      () => tgbpBalance(payTo),
      (balance) => balance - sellerBefore === total,
    )
    check(sellerAfter - sellerBefore === total, `the seller received ${pence(total)}`)

    const gas: Record<string, bigint> = {}
    for (const [name, hash] of [
      ['deposit', depositHash],
      ['claim', claimHash],
      ['sweep', sweepHash],
    ] as const) {
      if (!hash || !isHash(hash)) continue
      const receipt = await publicClient.waitForTransactionReceipt({ hash })
      check(receipt.status === 'success', `the ${name} transaction succeeded`)
      gas[name] = receipt.gasUsed
    }
    log('')
    log('Run log')
    log(`  Deposit: ${tx(depositHash)} (gas ${gas.deposit ?? '?'})`)
    log(`  Claim, all ${PAYMENTS} payments: ${tx(claimHash)} (gas ${gas.claim ?? '?'})`)
    log(`  Sweep to the seller: ${tx(sweepHash)} (gas ${gas.sweep ?? '?'})`)
    const all = (gas.deposit ?? 0n) + (gas.claim ?? 0n) + (gas.sweep ?? 0n)
    log(
      `  Gas for all ${PAYMENTS} payments: ${all}, ${all / BigInt(PAYMENTS)} each; ` +
        'one exact-scheme settlement uses about 154,000',
    )
    if (values['fork-fund']) log('  (A fork run: these transactions are not on the explorer.)')
  } finally {
    server.closeAllConnections()
    server.close()
    if (values.log !== undefined) await appendFile(values.log, `${runLog.join('\n')}\n`)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
