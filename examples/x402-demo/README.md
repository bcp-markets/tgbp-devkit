# x402 demo: an agent pays 5p of tGBP for an API call

`demo.ts` runs a paid API and an agent that pays for it with test tGBP on Base Sepolia.

1. It makes a fresh payer key in memory and checks that the payer holds 0 ETH.
2. The payer receives 5p of test tGBP.
3. It starts the [example seller](../x402-seller) in the same process; it prices `GET /quote` at 5p
   with `tgbpPaymentMiddleware`.
4. The agent calls `/quote` with `createTgbpPaymentFetch`. It gets HTTP 402. Its spend policy
   lists `/quote` as the one service it may pay. This is the first payment to that service, so
   the guard asks the owner, and the demo approves. The guard then allows the 5p and records it
   in the spend ledger. It signs an EIP-2612 permit for
   Permit2 and a Permit2 transfer, and sends the request again with the payment.
5. The x402.org facilitator settles the payment on Base Sepolia and pays the gas. The server
   returns the quote.
6. The script checks the settlement on chain: the payer paid exactly 5p, the payee received 5p,
   and the payer still holds 0 ETH. It checks that the 5p used up the run's daily cap, too. It
   exits 1 if any check fails.

## Run it

You need test tGBP on Base Sepolia. The faucet sends 10 test tGBP, once a day per address:

```sh
npx -p @bcptechnologies/tgbp-kit tgbp-faucet <address>
```

Fund your Foundry keystore account with it and pass `--fund-from`, or pass `--pay-to` and run the
faucet on the payer address the demo prints.

```sh
pnpm install
pnpm x402:demo --fund-from <foundry keystore account>   # cast sends the payer 5p from it
pnpm x402:demo --pay-to <address>                       # or fund the printed payer yourself
pnpm x402:demo --pay-to <address> --faucet              # the test tGBP faucet funds the payer
pnpm x402:demo --pay-to <address> --mpp                 # pay over MPP instead of x402
```

With `--fund-from`, the keystore needs a little Base Sepolia ETH for that one transfer, and the
payment goes back to the keystore's address. Set `BASE_SEPOLIA_RPC_URL` to use your own RPC
endpoint instead of `https://sepolia.base.org`.

## On Base mainnet

With `--chain base` the demo pays real tGBP through the facilitator you name, since x402.org
serves testnets only. Set `BASE_RPC_URL`, and `X402_FACILITATOR_TOKEN` if the facilitator needs a
bearer token. `--pence` sets the price:

```sh
pnpm x402:demo --chain base --pence 1 --facilitator <url> --fund-from <foundry keystore account>
```

[`facilitator/`](../../facilitator/README.md) is the facilitator to run it against.

## A recorded run

<!-- x402-demo-run -->

On 29 October 2026 a fresh payer holding 0 ETH paid 5p of test tGBP to the
[example seller](../x402-seller) for `/quote` and got the quote back. The seller sent the quote
only once the facilitator had settled the payment, in Base Sepolia block 51927547:
[`0x6fad6bf6…c1d25e0`](https://sepolia.basescan.org/tx/0x6fad6bf65c1a8539af55f4d459baffabfe6e69213eae0ca9fd3fbab67c1d25e0).

```text
PASS  payer holds 0 ETH
API response 200: {"quote":"GBP is the currency of the United Kingdom","paidWith":"5p of test tGBP"}
PASS  the paid request got the API response
PASS  the settlement transaction succeeded on Base Sepolia
PASS  the settlement moved exactly 5p of tGBP from the payer to 0xd63Cda198C9bc1D9B02Ab052D11bC66907236BBd
PASS  the payer paid 5p, once
PASS  the payer still holds 0 ETH: the facilitator paid the gas
PASS  the spend ledger counted the payment against the daily cap
```

## On Solana devnet

`solana.ts` runs the same flow with test tGBP on Solana devnet, through
`createTgbpSolanaPaymentFetch`.

1. It checks that the payee already holds a tGBP token account, since the facilitator does not
   create one, and makes a fresh payer key in memory that holds 0 SOL.
2. It prints the `spl-token transfer` line that sends the payer 5p of devnet tGBP, and waits up
   to 15 minutes for it.
3. The agent pays the example seller 5p. The payment is a transaction of three instructions: a
   compute unit limit, a compute unit price and one tGBP `transferChecked`, with no memo. The
   x402.org facilitator signs as fee payer and submits it.
4. The script reads the transaction back and checks that it succeeded, that the facilitator paid
   the fee, that it holds no memo, that exactly 5p moved from the payer to the payee, and that the
   payer still holds 0 SOL. It exits 1 if any check fails.

```sh
pnpm x402:solana-demo --pay-to <devnet wallet that holds a tGBP token account>
```

Set `SOLANA_DEVNET_RPC_URL` to use your own RPC endpoint instead of `https://api.devnet.solana.com`.

## A streaming session on Solana devnet

`solana-session.ts` streams 150 units at 1p each in one MPP session, through
`openTgbpSolanaSession` from `@bcptechnologies/tgbp-kit/mpp/solana`, against the example seller's
`GET /stream`.

1. It makes a fresh payer key and a fresh seller key in memory, and waits up to 15 minutes for
   0.05 devnet SOL for the seller and 2 test tGBP for the payer. It prints one runnable line for
   each, a `solana transfer` and an `spl-token transfer`, both paid from the default Solana CLI
   wallet; [faucet.solana.com](https://faucet.solana.com) sends that wallet devnet SOL. The payer
   gets no SOL.
2. The seller creates its own tGBP token account, and the devnet treasury's, if either is missing.
3. The agent opens a session with a 200p deposit. The spend guard authorizes the whole deposit
   once, and the ledger records it. The seller submits the open transaction and pays its fee.
4. The agent pays 150 units, one voucher each, then closes. The seller settles the last voucher
   and returns the unused 50p in one transaction.
5. The script checks on chain that exactly two transactions touched the channel and both
   succeeded, that the payer's tGBP fell by exactly 150p, that the seller received it, that the
   payer still holds 0 SOL, and that the ledger holds the deposit and the close record. It prints
   both transactions' explorer links, and exits 1 if any check fails.

```sh
pnpm x402:solana-session | tee examples/x402-demo/solana-session-run.log
```

Set `SOLANA_DEVNET_RPC_URL` to use your own RPC endpoint.
