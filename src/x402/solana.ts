// The Solana side of the x402 client. `client.ts` loads it on the first Solana
// payment, so a buyer on an EVM chain needs neither `@solana/kit` nor
// `@solana-program/token`. Not part of the public API.
import {
  type Address,
  address,
  appendTransactionMessageInstructions,
  type Commitment,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type Instruction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  type Rpc,
  type SolanaRpcApi,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type TransactionSigner,
} from '@solana/kit'
import { AccountState, getTransferCheckedInstruction } from '@solana-program/token'
import type { PaymentRequirements, SchemeNetworkClient } from '@x402/core/types'

import { TgbpKitError } from '../errors.js'
import type { SolanaTokenDeployment } from '../registry/index.js'
import {
  associatedTokenAccount,
  bannedError,
  insufficientError,
  readTokenAccount,
} from '../solana/accounts.js'

const COMPUTE_BUDGET_PROGRAM = address('ComputeBudget111111111111111111111111111111')
/** The compute unit price x402's own Solana client sets, and the floor of the limit it sets. */
const COMPUTE_UNIT_LIMIT = 20_000
const COMPUTE_UNIT_PRICE_MICROLAMPORTS = 1n
const COMMITMENT: Commitment = 'confirmed'

/** A signed Solana payment and the block height after which it can no longer land. */
export interface SignedSolanaPayment {
  transaction: string
  lastValidBlockHeight: bigint
}

/**
 * Reads the payer's and the payee's tGBP token accounts and throws a
 * `TgbpKitError` before anything is signed when the payment would fail: a
 * frozen account, too little tGBP, or a payee with no token account, which
 * the facilitator cannot create. These checks are best effort: the state can
 * change before the facilitator settles.
 */
export async function assertCanPay(
  rpc: Rpc<SolanaRpcApi>,
  token: SolanaTokenDeployment,
  payer: Address,
  payTo: Address,
  amount: bigint,
): Promise<void> {
  const [source, destination] = await Promise.all([
    associatedTokenAccount(token, payer),
    associatedTokenAccount(token, payTo),
  ])
  const [sourceState, destinationState] = await Promise.all([
    readTokenAccount(rpc, source, COMMITMENT),
    readTokenAccount(rpc, destination, COMMITMENT),
  ])
  if (sourceState.account?.state === AccountState.Frozen) throw bannedError(token, payer)
  if (destinationState.account?.state === AccountState.Frozen) throw bannedError(token, payTo)
  const balance = sourceState.account?.amount ?? 0n
  if (balance < amount) throw insufficientError(token, payer, balance, amount)
  if (destinationState.account === null) {
    throw new TgbpKitError(
      'PAYMENT_NOT_OFFERED',
      `${payTo} has no tGBP token account on ${token.chain}, and the x402 facilitator does not create one`,
      { details: { chain: token.chain, payTo, tokenAccount: destination } },
    )
  }
}

/**
 * The x402 exact scheme on Solana, as a transaction of exactly three
 * instructions: a compute unit limit, a compute unit price, and one tGBP
 * `transferChecked` from the payer's token account to the payee's. It leaves
 * out the random Memo that x402's own Solana client adds, so a wallet policy
 * that reads one SPL transfer can check the amount and payee. The facilitator
 * named in `extra.feePayer` pays the fee and signs last; the payer signs only
 * the transfer. The blockhash comes from `rpc`, never from the server's terms.
 *
 * x402's client makes each transaction unique with a random memo. Here a
 * random compute unit limit above 20,000 does it instead, so two equal
 * payments built on one blockhash are still two transactions.
 *
 * `signed()` returns the last payment the scheme built. One payment fetch
 * builds one payment at a time, so it is the one just signed.
 */
export function exactSolanaScheme(
  rpc: Rpc<SolanaRpcApi>,
  signer: TransactionSigner,
  token: SolanaTokenDeployment,
): SchemeNetworkClient & { signed: () => SignedSolanaPayment | undefined } {
  let last: SignedSolanaPayment | undefined
  return {
    scheme: 'exact',
    signed: () => last,
    async createPaymentPayload(x402Version: number, requirements: PaymentRequirements) {
      last = undefined
      const feePayer = address(requirements.extra?.feePayer as string)
      const [source, destination] = await Promise.all([
        associatedTokenAccount(token, signer.address),
        associatedTokenAccount(token, address(requirements.payTo)),
      ])
      const instructions: Instruction[] = [
        computeBudget(2, u32(COMPUTE_UNIT_LIMIT + randomU16())),
        computeBudget(3, u64(COMPUTE_UNIT_PRICE_MICROLAMPORTS)),
        getTransferCheckedInstruction({
          source,
          mint: address(token.address),
          destination,
          authority: signer,
          amount: BigInt(requirements.amount),
          decimals: token.decimals,
        }),
      ]
      const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: COMMITMENT }).send()
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      )
      const transaction = getBase64EncodedWireTransaction(
        await partiallySignTransactionMessageWithSigners(message),
      )
      last = { transaction, lastValidBlockHeight: blockhash.lastValidBlockHeight }
      return { x402Version, payload: { transaction } }
    },
  }
}

function computeBudget(discriminator: number, value: Uint8Array): Instruction {
  return { programAddress: COMPUTE_BUDGET_PROGRAM, data: new Uint8Array([discriminator, ...value]) }
}

function randomU16(): number {
  return crypto.getRandomValues(new Uint16Array(1))[0] ?? 0
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return bytes
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, value, true)
  return bytes
}
