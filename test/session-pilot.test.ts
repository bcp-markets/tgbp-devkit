import { type Address, parseUnits } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runPilot } from '../examples/session-keys/pilot.js'
import { type SessionChain, startSessionChain } from './session-chain.js'

/** The Base Sepolia pilot script, run on a local chain with the same Delegation Framework code. */
describe('the session-key pilot', () => {
  let chain: SessionChain

  beforeAll(async () => {
    chain = await startSessionChain()
  })

  afterAll(() => chain?.stop())

  it('pays inside the limits and sees every uncovered payment revert on chain', async () => {
    const owner = chain.wallet(1)
    const token = await chain.deployToken(owner.account?.address as Address, parseUnits('1', 18))
    const lines: string[] = []
    await runPilot({
      publicClient: chain.publicClient,
      owner,
      agent: chain.wallet(2),
      gas: chain.wallet(3),
      token,
      payee: chain.wallet(4).account?.address as Address,
      async waitUntil(timestamp) {
        const now = Number((await chain.publicClient.getBlock()).timestamp)
        await chain.advance(Math.max(1, timestamp - now + 1))
      },
      log: (line) => lines.push(line),
    })
    expect(lines.filter((line) => line.startsWith('PASS'))).toHaveLength(8)
    expect(lines.at(-1)).toBe('ALL PASS')
    expect(await chain.balanceOf(token, chain.wallet(4).account?.address as Address)).toBe(
      parseUnits('0.05', 18),
    )
  })
})
