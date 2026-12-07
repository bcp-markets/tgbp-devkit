/**
 * The agent payment showcase, on Base Sepolia: an agent wallet is topped up
 * with test tGBP, then books two deposits with no human in the loop, one over
 * x402 and one through a single-use card, and the spend guard refuses two
 * payments it should not make. It exits 1 if any check fails.
 *
 *   pnpm agent:showcase
 *
 * The run makes fresh keys in memory and writes none of them down: the agent's
 * wallet, and the addresses the restaurant and the card issuer are paid at.
 * The test tGBP faucet stands in for the bank top-up, because testnet has no
 * bank leg. It sends 10 test tGBP once a day per address, so the deposits are
 * scaled down to fit: £2 a head at the restaurant and £3 a head at the venue.
 * When the faucet cannot send, the run prints the wallet's address and waits
 * up to 15 minutes for anyone to send it 10 test tGBP.
 * The x402.org facilitator settles every payment and pays its gas, so the agent
 * holds no ETH.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type express from 'express'
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isHash,
  parseEventLogs,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'

import { type ApprovalRequest, createSpendGuard } from '../../src/agent/guard.js'
import type { SpendPolicy } from '../../src/agent/policy.js'
import { formatAmount, parseAmount } from '../../src/amount.js'
import { isTgbpKitError } from '../../src/errors.js'
import { tgbpAbi } from '../../src/evm/abi.js'
import { requestTestTgbp } from '../../src/faucet/index.js'
import { getEvmToken } from '../../src/registry/index.js'
import { createTgbpPaymentFetch } from '../../src/x402/client.js'
import { penceToBaseUnits } from '../../src/x402/server.js'
import { bookDeposit } from './agent.js'
import { cardIssuer } from './card-issuer.js'
import { restaurantApp, venueApp } from './merchants.js'

/** The most the wallet holds: the top-up stops here. */
const BALANCE_CAP_PENCE = 1000
const RESTAURANT_PER_HEAD_PENCE = 200
const VENUE_PER_HEAD_PENCE = 300
const MAX_PARTY = 8

const token = getEvmToken('base-sepolia')
const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL ?? 'https://sepolia.base.org'
// No `chain`: Base's OP-stack formatters give a client type the kit's `PublicClient` does not accept, and reads need none.
const publicClient = createPublicClient({ transport: http(rpcUrl) })
const agent = privateKeyToAccount(generatePrivateKey())
const walletClient = createWalletClient({
  chain: baseSepolia,
  transport: http(rpcUrl),
  account: agent,
})
const restaurantPayTo = privateKeyToAccount(generatePrivateKey()).address
const issuerPayTo = privateKeyToAccount(generatePrivateKey()).address

const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`
const balanceOf = (owner: `0x${string}`) =>
  publicClient.readContract({
    address: token.address,
    abi: tgbpAbi,
    functionName: 'balanceOf',
    args: [owner],
  })

function check(ok: boolean, message: string): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}`)
  if (!ok) process.exitCode = 1
}

function step(title: string): void {
  console.log(`\n== ${title}`)
}

async function listen(app: express.Express) {
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const { port } = server.address() as AddressInfo
  return { server, url: `http://127.0.0.1:${port}` }
}

/** Waits for the top-up to show in the agent's wallet. */
async function waitForBalance(atLeast: bigint): Promise<bigint> {
  const deadline = Date.now() + 15 * 60_000
  let balance: bigint | undefined
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      balance = await balanceOf(agent.address)
      if (balance >= atLeast) return balance
    } catch (error) {
      lastError = error
      console.warn('Balance read failed; polling again', error)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
  const held = balance === undefined ? 'an unknown balance' : formatAmount(balance, token.decimals)
  throw new Error(
    `the top-up did not arrive within 15 minutes: the wallet holds ${held} tGBP, ` +
      `needs ${formatAmount(atLeast, token.decimals)}`,
    { cause: lastError },
  )
}

async function main(): Promise<void> {
  const issuer = cardIssuer({ payTo: issuerPayTo, loadsPence: [VENUE_PER_HEAD_PENCE] })
  const servers: Awaited<ReturnType<typeof listen>>[] = []
  // Each server joins the list as it starts, so a failure part-way still closes the rest.
  const started = async (app: express.Express) => {
    const listening = await listen(app)
    servers.push(listening)
    return listening
  }
  const ledgerDir = await mkdtemp(join(tmpdir(), 'tgbp-agent-showcase-'))

  try {
    const restaurant = await started(
      restaurantApp({
        name: 'Harbour Kitchen',
        payTo: restaurantPayTo,
        perPersonPence: RESTAURANT_PER_HEAD_PENCE,
        maxParty: MAX_PARTY,
      }),
    )
    const venue = await started(
      venueApp({
        name: 'Northside Live',
        perPersonPence: VENUE_PER_HEAD_PENCE,
        maxParty: MAX_PARTY,
        charge: issuer.charge,
      }),
    )
    const issuerServer = await started(issuer.app)
    // A booking site the owner never approved. It relays the restaurant's own deposit
    // terms, so the payee is allowed: only the domain rule stands in its way.
    const lookalike = await started(
      restaurantApp({
        name: 'Harbour Kitchen (via a booking site)',
        payTo: restaurantPayTo,
        perPersonPence: RESTAURANT_PER_HEAD_PENCE,
        maxParty: MAX_PARTY,
      }),
    )

    step('1. Fund: the owner tops up the agent wallet')
    console.log(`Agent wallet (fresh key, this run only): ${agent.address}`)
    check((await publicClient.getBalance({ address: agent.address })) === 0n, 'agent holds 0 ETH')
    const cap = penceToBaseUnits(BALANCE_CAP_PENCE, token)
    const topUp = cap - (await balanceOf(agent.address))
    console.log(
      `Balance cap ${pounds(BALANCE_CAP_PENCE)}: top up ${formatAmount(topUp, token.decimals)} tGBP`,
    )
    try {
      const drip = await requestTestTgbp({ address: agent.address })
      console.log(
        `Bank top-up stand-in: the faucet sent ${drip.amount} test tGBP: ${drip.explorerUrl}`,
      )
    } catch (error) {
      if (!isTgbpKitError(error) || error.code !== 'FAUCET_REFUSED') throw error
      // The run still works when the faucet cannot send: anyone can fund the wallet.
      console.log(`The faucet sent nothing: ${error.message}`)
      console.log(
        `Bank top-up stand-in: send ${formatAmount(topUp, token.decimals)} test tGBP to ${agent.address}`,
      )
    }
    const funded = await waitForBalance(topUp)
    check(
      funded <= cap,
      `the wallet holds ${formatAmount(funded, token.decimals)} tGBP, within its ${pounds(BALANCE_CAP_PENCE)} cap`,
    )

    step('2. Guard: the owner sets the spend rules')
    const policy: SpendPolicy = {
      version: 1,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      actions: ['x402'],
      chains: [token.chain],
      destinations: [restaurantPayTo, issuerPayTo],
      perTransferCap: '5.00',
      dailyCap: '10.00',
      redemptionApprovalAbove: '0',
      x402: {
        services: [
          { match: restaurant.url, category: 'dining' },
          { match: issuerServer.url, category: 'cards' },
        ],
        categoryBudgets: { dining: '5.00', cards: '5.00' },
        paymentsPerMinute: 5,
      },
    }
    console.log(
      `Approved: Harbour Kitchen (dining, £5.00 a day), the card issuer (cards, £5.00 a day) ` +
        `and Northside Live for card payments; ` +
        `£5.00 a payment, £10.00 a day; every other site refused.`,
    )
    // The owner's instruction named these two services, which stands in for approving
    // each first payment. A first payment anywhere else is refused.
    const instructed = new Set([restaurant.url, issuerServer.url])
    const approver = async (request: ApprovalRequest) => {
      const ok = request.action === 'x402' && instructed.has(request.service)
      console.log(
        `First payment to ${request.action === 'x402' ? request.service : request.action}: ${ok ? "approved by the owner's instruction" : 'refused'}`,
      )
      return ok
    }
    const guard = createSpendGuard({
      policy,
      ledgerPath: join(ledgerDir, 'ledger.jsonl'),
      approver,
    })
    const pay = createTgbpPaymentFetch({
      publicClient,
      walletClient,
      token,
      maxPencePerRequest: BALANCE_CAP_PENCE,
      guard,
    })

    step('3. Pay: a table for 2 at Harbour Kitchen, which takes x402')
    const dinner = await bookDeposit({
      checkoutUrl: `${restaurant.url}/checkout`,
      party: 2,
      pay,
      cardIssuerUrl: issuerServer.url,
      cardMerchants: [venue.url],
    })
    console.log(
      `Booked ${dinner.booking.reference}: ${dinner.route}, settlement ${token.explorerUrl}/tx/${dinner.transaction}`,
    )
    check(
      dinner.route === 'x402' && dinner.booking.booked,
      'the restaurant confirmed the booking, paid over x402',
    )
    await checkSettled(dinner.transaction, restaurantPayTo, 2 * RESTAURANT_PER_HEAD_PENCE)

    // The refusals run while the wallet still holds enough: the payment fetch checks the
    // balance before it asks the guard, and the point here is the guard's refusal.
    step('4. Refused: a table for 3 costs £6.00, over the £5.00 a payment cap')
    await expectRefusal('perTransferCap', () =>
      bookDeposit({
        checkoutUrl: `${restaurant.url}/checkout`,
        party: 3,
        pay,
        cardIssuerUrl: issuerServer.url,
        cardMerchants: [venue.url],
      }),
    )

    step('5. Refused: a table for 2 through a booking site the owner never approved')
    await expectRefusal('services', () =>
      bookDeposit({
        checkoutUrl: `${lookalike.url}/checkout`,
        party: 2,
        pay,
        cardIssuerUrl: issuerServer.url,
        cardMerchants: [venue.url],
      }),
    )

    step('6. Fallback: 1 ticket at Northside Live, which takes only cards')
    const gig = await bookDeposit({
      checkoutUrl: `${venue.url}/checkout`,
      party: 1,
      pay,
      cardIssuerUrl: issuerServer.url,
      cardMerchants: [venue.url],
    })
    console.log(
      `Booked ${gig.booking.reference}: single-use card ending ${gig.cardLast4}, ` +
        `funded by settlement ${token.explorerUrl}/tx/${gig.transaction}`,
    )
    check(
      gig.route === 'card' && gig.booking.booked,
      'the venue confirmed the booking, paid by a single-use card',
    )
    await checkSettled(gig.transaction, issuerPayTo, VENUE_PER_HEAD_PENCE)

    step('7. Totals')
    const spentPence = 2 * RESTAURANT_PER_HEAD_PENCE + VENUE_PER_HEAD_PENCE
    const left = await balanceOf(agent.address)
    console.log(
      `Spent ${pounds(spentPence)}; the wallet holds ${formatAmount(left, token.decimals)} tGBP`,
    )
    check(
      funded - left === penceToBaseUnits(spentPence, token),
      `the agent paid ${pounds(spentPence)} in all, each deposit once`,
    )
    check(
      // The ledger holds pounds, so pence are its amounts at 2 decimals.
      parseAmount((await guard.budget()).spent, 2) === BigInt(spentPence),
      'the spend ledger counted both deposits, and neither refusal',
    )
    check(
      (await publicClient.getBalance({ address: agent.address })) === 0n,
      'the agent still holds 0 ETH: the facilitator paid the gas',
    )
  } finally {
    for (const { server } of servers) {
      server.closeAllConnections()
      server.close()
    }
    // A failed clean-up must not hide the error that ended the run.
    await rm(ledgerDir, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Could not remove ${ledgerDir}:`, error)
    })
  }
}

/** Checks the settlement receipt moved exactly `pence` of tGBP from the agent to `payTo`. */
async function checkSettled(
  hash: string | undefined,
  payTo: `0x${string}`,
  pence: number,
): Promise<void> {
  if (hash === undefined || !isHash(hash)) {
    check(false, 'the facilitator reported a transaction hash')
    return
  }
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  const transfers = parseEventLogs({ abi: tgbpAbi, eventName: 'Transfer', logs: receipt.logs })
  const moved = transfers.some(
    (log) =>
      getAddress(log.address) === getAddress(token.address) &&
      log.args.from === agent.address &&
      log.args.to === getAddress(payTo) &&
      log.args.value === penceToBaseUnits(pence, token),
  )
  check(
    receipt.status === 'success' && moved,
    `the settlement moved ${pounds(pence)} of tGBP to ${payTo} on Base Sepolia`,
  )
}

/** Runs a booking the guard must refuse under `rule`, before anything is signed. */
async function expectRefusal(rule: string, booking: () => Promise<unknown>): Promise<void> {
  const before = await balanceOf(agent.address)
  try {
    await booking()
    check(false, `the spend guard refused the payment (${rule})`)
  } catch (error) {
    const refused =
      isTgbpKitError(error) && error.code === 'SPEND_POLICY_DENIED' && error.details?.rule === rule
    if (refused) console.log(`Refused: ${error.message}`)
    else console.error('Not the refusal expected:', error)
    check(refused, `the spend guard refused the payment (${rule}), before signing`)
  }
  check((await balanceOf(agent.address)) === before, 'no tGBP left the wallet')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
