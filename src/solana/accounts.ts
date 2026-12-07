// Internal helpers shared by the Solana and x402 modules. Not part of the public API.
import {
  type Address,
  type Commitment,
  getBase64Encoder,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit'
import {
  findAssociatedTokenPda,
  getTokenDecoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token'

import { TgbpKitError } from '../errors.js'
import type { SolanaTokenDeployment } from '../registry/index.js'

export async function associatedTokenAccount(
  token: SolanaTokenDeployment,
  owner: Address,
): Promise<Address> {
  const [pda] = await findAssociatedTokenPda({
    owner,
    mint: token.address as Address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  })
  return pda
}

export async function readTokenAccount(
  rpc: Rpc<SolanaRpcApi>,
  address: Address,
  commitment: Commitment,
) {
  const { context, value } = await rpc
    .getAccountInfo(address, { commitment, encoding: 'base64' })
    .send()
  const account = value ? getTokenDecoder().decode(getBase64Encoder().encode(value.data[0])) : null
  return { slot: context.slot, account }
}

export function bannedError(
  token: SolanaTokenDeployment,
  address?: Address,
  cause?: unknown,
  extra: Record<string, unknown> = {},
) {
  const who = address ? `${address}'s tGBP account is` : 'A tGBP account in this transfer is'
  return new TgbpKitError('ADDRESS_BANNED', `${who} frozen on ${token.chain}`, {
    cause,
    details: { chain: token.chain, ...(address ? { address } : {}), ...extra },
  })
}

export function insufficientError(
  token: SolanaTokenDeployment,
  address: Address | undefined,
  balance: bigint | undefined,
  needed: bigint | undefined,
  cause?: unknown,
  extra: Record<string, unknown> = {},
) {
  const known = balance !== undefined && needed !== undefined
  return new TgbpKitError(
    'INSUFFICIENT_BALANCE',
    known
      ? `Insufficient tGBP on ${token.chain}: balance ${balance}, needed ${needed}`
      : `Insufficient tGBP on ${token.chain}`,
    { cause, details: { chain: token.chain, address, balance, needed, ...extra } },
  )
}
