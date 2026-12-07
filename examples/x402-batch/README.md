# x402 batch settlement: 50 payments, one claim

`batch.ts` proves that the [facilitator](../../facilitator/README.md) settles many small x402
payments in one transaction. One payer pays one seller 1p of test tGBP 50 times on Base Sepolia,
in x402's `batch-settlement` scheme with the facilitator keeping the vouchers.

1. It makes fresh keys in memory for this run: the facilitator's gas key and claim authorizer,
   the seller's refund authorizer, and the payer. None is written down.
2. The payer receives £1 of test tGBP, and the gas key a little ETH. The payer gets no ETH.
3. In the same process it runs the facilitator (`TgbpBatchSettlementScheme`, built as the Worker
   builds it, with in-memory storage), a seller that prices `GET /data` at 1p with the x402
   Express middleware, and a payer using the x402 batch-settlement client. The seller calls the
   facilitator's HTTP handler directly, with its bearer token.
4. The first payment deposits £1 into the escrow contract. tGBP has EIP-2612 `permit` and no
   EIP-3009, so the deposit goes through Permit2. The payer signs a permit for Permit2 and the
   facilitator submits it with the deposit, so the payer needs no ETH and sends no transaction.
5. Each of the 50 payments is the library's real flow: HTTP 402, a signed voucher, the
   facilitator's verify and settle, then the data. Payments 2 to 50 send no transaction.
6. At 50p the seller's claim trigger is due. The script runs the facilitator's claim once: one
   claim transaction covers all 50 payments, then a sweep moves the 50p to the seller.
7. It checks on chain that the channel's `totalClaimed` is 50p, the seller received 50p, the payer
   moved £1 into escrow once and sent no transaction, and the facilitator sent exactly one claim.
   It exits 1 if any check fails.

The seller's limits here are a 50p claim trigger, one hour, and £1 owed per payer. The other 50p
stays in escrow for the payer.

## Run it on Base Sepolia

Your Foundry keystore account needs £1 of test tGBP and a little Base Sepolia ETH. The faucet
sends 10 test tGBP, once a day per address:

```sh
npx -p @bcptechnologies/tgbp-kit tgbp-faucet <address>
```

```sh
pnpm install
pnpm exec tsx examples/x402-batch/batch.ts --fund-from <foundry keystore account> \
  --log ~/x402-batch-run.log
```

`cast` sends the payer £1 of test tGBP and the gas key 0.002 ETH from the keystore, so it asks for
the keystore password twice. The seller is the keystore's address unless `--pay-to <address>`
names another. `--deposit-pence` changes the deposit (default 100). `--rpc <url>` uses your own
RPC endpoint instead of `https://sepolia.base.org`.

## Rehearse it on a fork

```sh
anvil --fork-url https://sepolia.base.org --port 8547 &
pnpm exec tsx examples/x402-batch/batch.ts --rpc http://127.0.0.1:8547 --fork-fund
```

`--fork-fund` needs no keystore. It sets the gas key's ETH with `anvil_setBalance` and the payer's
tGBP with `anvil_setStorageAt`, and pays a fresh seller address unless `--pay-to` names one.

## What the log shows

The script prints a PASS or FAIL line for each check, the facilitator's `batch-claim` and
`batch-sweep` lines, and a run log: the deposit, the one claim and the sweep, each with its
explorer link and gas used. `--log <path>` appends the same lines to a file.

On a fork rehearsal the three transactions used 194,220 gas for the deposit, 77,736 for the claim
and 77,738 for the sweep: 349,694 for all 50 payments, about 7,000 each. One `exact` settlement
uses about 154,000.
