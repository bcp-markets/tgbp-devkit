# x402 seller example: charge 5p of tGBP per API call

`seller.ts` is a paid API on Base Sepolia, or on Solana devnet. `GET /quote` costs 5p of test tGBP
and `GET /health` is free. Buyers pay over x402, or on Base Sepolia over MPP (the
[Machine Payments Protocol](https://mpp.dev)) too. It uses `tgbpPaymentMiddleware` from
`@bcptechnologies/tgbp-kit/x402/server` and the x402.org facilitator, which settles each payment
and pays the gas. The seller holds no key.

## Run it

```sh
pnpm install
pnpm x402:seller --pay-to <address>              # listens on http://127.0.0.1:4021
pnpm x402:seller --pay-to <address> --port 8080
MPP_SECRET_KEY=<32+ random bytes> pnpm x402:seller --pay-to <address>   # keep MPP challenges valid across restarts
pnpm x402:seller --chain solana-devnet --pay-to <Solana wallet>   # the wallet needs a tGBP token account
```

An unpaid `GET /quote` gets HTTP 402 with the tGBP payment terms in the `PAYMENT-REQUIRED` header.
Pay it with `createTgbpPaymentFetch` from `@bcptechnologies/tgbp-kit/x402/client`, or
`createTgbpSolanaPaymentFetch` on Solana, or run the
[x402 demo](../x402-demo), whose agent pays this seller.

## What a buyer gets back

The quote goes out only after the payment settles on chain:

| Settlement | Answer |
|---|---|
| Confirmed | `200` with the quote, and the settlement in the `PAYMENT-RESPONSE` header. |
| Pending, or the facilitator gave no answer | `503` with `Retry-After: 2` and no quote. Retry with the same payment header. |
| Already settled for an earlier request | `402` with `payment_already_settled`. One payment buys one quote. |
| Failed | `402` with the facilitator's reason. |

A pending settlement never gets a 402: a 402 asks the buyer to pay, and a second payment while the
first is still settling would charge them twice. A retry of a pending payment skips verification,
because its Permit2 nonce may already be spent on chain. It asks the facilitator to settle that
same payment again, and the facilitator reports how the first submission ended. The `/quote`
handler runs on each retry; only the confirmed one sends the quote.

## Paying over MPP

The same 402 carries an MPP challenge, `WWW-Authenticate: Payment` with `method="tgbp"` and
`intent="charge"`. MPP's stock `evm` method signs an EIP-3009 authorization, and tGBP has EIP-2612
`permit` but not EIP-3009, so [`mpp.ts`](mpp.ts) defines a custom method, `tgbp`, per
[mpp.dev's custom-method spec](https://mpp.dev/payment-methods/custom.md):

- **Request:** `amount` in base units, `currency` (the tGBP contract), `recipient`, and
  `methodDetails` with the chain id, decimals, tGBP's EIP-712 domain and the payment window.
- **Credential payload:** the x402 exact-scheme Permit2 payload and its `eip2612GasSponsoring`
  extension, signed the way the x402 client signs them.
- **Verification and settlement:** the seller rebuilds the x402 terms from the challenge, which
  mppx has checked against its HMAC, and has the same facilitator verify and settle the payment.
- **Receipt:** `Payment-Receipt`, whose `reference` is the settlement transaction.

Pay it with `tgbpMppClientMethod` and `Mppx.create` from `mppx/client`, with
`fetch: retryPendingMpp()`, or run `pnpm x402:demo --pay-to <address> --mpp`. Over MPP the payment
settles before the quote is written:

| Settlement | Answer |
|---|---|
| Confirmed | `200` with the quote and `Payment-Receipt`. |
| Pending, or the facilitator gave no answer | `503` with `Retry-After: 2`. Retry with the same credential. |
| Already settled, over MPP or x402 | `402`, a replayed credential. One payment buys one quote. |
| Refused or failed | `402` with a fresh challenge and the reason. |

`retryPendingMpp` resends the same credential while the answer is 503. Calling the mppx fetch
again instead starts over and signs a second payment while the first may still land. Each
challenge stays valid for the payment window plus ten minutes, so a pending payment can still be
retried with it.

The buyer has paid before the route runs. A route that fails afterwards keeps the payment and
sends no quote, and a retry of the credential is refused, so keep paid routes simple enough not
to fail. A buyer whose connection drops while the payment settles loses the quote the same way.

Both protocols settle through one facilitator wrapper and share its record of payments, so a
signed payment that bought a quote over one protocol is refused over the other. Without
`MPP_SECRET_KEY` the seller makes a random key at start, and challenges issued before a restart
stop working.

The seller remembers payments in its own process until ten minutes after their deadline. Behind a load
balancer, send a buyer's retries to the instance that took the payment.
