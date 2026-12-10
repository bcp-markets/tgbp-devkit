# Streaming sessions on Solana

> **For AI agents.** This page is also Markdown, at [/sessions.md](https://dev.tokenisedgbp.com/sessions.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

An x402 payment buys one request with one on-chain transaction. A stream of small requests pays better in a session of the [Machine Payments Protocol](https://mpp.dev) (MPP): the buyer escrows a deposit in a payment channel once, then pays each unit with a voucher, a running total it signs off chain. Closing the session settles the last voucher and returns the rest of the deposit. The open and the close are the only two on-chain transactions, however many units the session pays for.

`@bcptechnologies/tgbp-kit/mpp/solana` is the client, in tGBP on Solana devnet. It runs on [`@solana/mpp`](https://www.npmjs.com/package/@solana/mpp), in pull mode with vouchers the client signs. Install `@solana/kit`, `@solana/mpp` and `mppx` next to the kit; it loads them when a session opens.

## Pay a stream

Point it at a seller's metered resource, such as the [example seller](https://github.com/bcp-markets/tgbp-devkit/tree/main/examples/x402-seller)'s `GET /stream` at 1p of test tGBP a unit. It needs a payer key that holds test tGBP on Solana devnet, and a spend policy that allows `x402` on `solana-devnet`, the seller's address, and the stream's URL as a service:

```
import { readFileSync } from 'node:fs'
import { createKeyPairSignerFromBytes } from '@solana/kit'
import { createSpendGuard, loadSpendPolicy } from '@bcptechnologies/tgbp-kit/agent'
import { openTgbpSolanaSession } from '@bcptechnologies/tgbp-kit/mpp/solana'

// A Solana CLI keypair file. The key holds the deposit in test tGBP, and needs no SOL.
const keypair = JSON.parse(readFileSync(process.env.PAYER_KEYPAIR ?? 'payer.json', 'utf8'))
const signer = await createKeyPairSignerFromBytes(new Uint8Array(keypair))
const guard = createSpendGuard({
  policy: await loadSpendPolicy('spend-policy.json'),
  ledgerPath: 'spend-policy.ledger.jsonl',
  approver: async () => true, // stands in for the owner, who approves the first payment to a service
})

const session = await openTgbpSolanaSession({
  url: 'https://api.example.com/stream', // the seller's metered resource
  signer,
  guard,
  depositPence: 20, // the most the session may spend, escrowed on open
  reason: 'a metered data stream',
})
for (let unit = 1; unit <= 10; unit++) {
  const response = await session.next() // one voucher, 1p more than the last
  console.log(await response.json())
}
const { signature, spent, refunded } = await session.close()
console.log(`https://explorer.solana.com/tx/${signature}?cluster=devnet`, spent, refunded)
```

`spent` and `refunded` are in tGBP base units: tGBP has 9 decimals on Solana, so 1p is 10,000,000.

## What the client checks

- **The terms.** It takes the seller's Solana `session` challenge only for the tGBP mint, 9 decimals and devnet, in pull mode with client-signed vouchers, with a unit price in `minVoucherDelta`. The channel must run on the payment-channels program `CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX`, pay no split to another recipient, and have an operator other than the buyer: the buyer signs the open, so another program could spend more than the deposit. Anything else throws `PAYMENT_NOT_OFFERED`, before the spend guard is asked. A deposit above the challenge's `cap` throws `PAYMENT_OVER_LIMIT`.
- **The spend policy, once.** Before anything is signed, the spend guard authorizes the whole deposit as one x402 payment that names the session's channel, after screening the payee as an x402 payment does (a devnet payee is never screened). It counts in full against the daily cap, the category budget and the payments a minute. A deposit the policy refuses throws `SPEND_POLICY_DENIED`, and nothing is signed or sent.
- **One voucher per unit.** Each `next()` signs a running total one unit price higher than the last, and stops with `PAYMENT_OVER_LIMIT`, signing nothing, once another unit would pass the deposit. Calls run one at a time, so no two vouchers share a total. A `402` with a fresh challenge for the same seller, price and program gets the same voucher once more; any other `402` throws `PAYMENT_REFUSED`. Once the spend policy expires, `next()` throws `SPEND_POLICY_DENIED` and signs nothing. The `signal` passed to `openTgbpSolanaSession` cancels the open only, so a deadline on the open never stops the close; pass `next()` its own signal.
- **The close.** `close()` asks the seller to settle. Its receipt names the close transaction, and the spend ledger then records what the session spent, in a `session-closed` record that counts nothing against the caps, once per session. A receipt that names no transaction throws `PAYMENT_UNCONFIRMED`, and the session stays open, so `close()` can be called again. A ledger that cannot record the close comes back as `ledgerError`, because the session closed.

## The ledger may overstate, never understate

The deposit stays counted in full after the session closes: the close record notes what was spent, and never gives budget back. A voucher counts as spent once it is signed, whatever the seller answers, so `spent` may be above what the seller settles, and `refunded` below what the close returns. A session writes no signed payment receipts yet; the spend ledger is its record.

## Who pays which fee

The seller is the channel's operator. The buyer signs the open transaction, which moves the deposit into the channel's escrow; the seller adds its signature, submits it, and pays its fee and the channel's rent. The close settles the highest voucher and returns the rest of the deposit in one transaction, which the seller signs and pays for. The buyer needs the deposit in tGBP and no SOL. Source: `@solana/mpp` 0.7.0, whose `buildOpenPaymentChannelTransaction` names the operator fee payer and rent payer, and whose server `handleClose` signs and sends the close.

The seller refuses a voucher that does not rise by at least the unit price over the last one it served, with `402`, a fresh challenge and `voucher-replayed` or `voucher-not-rising`. It takes only the `open`, `voucher` and `close` actions, an open only with a transaction that does nothing but open a channel the buyer funds, and a voucher only for a channel it opened. The [x402 demo](https://github.com/bcp-markets/tgbp-devkit/tree/main/examples/x402-demo)'s `pnpm x402:solana-session` runs a whole session on devnet, 150 units against a 200p deposit, and checks both transactions on chain.
