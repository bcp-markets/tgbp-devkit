# One approval for a task: an AP2 open mandate on Base Sepolia

A person signs one open AP2 v0.2 Payment Mandate for a task, and an agent pays under it. AP2 v0.1
called this an Intent Mandate. The mandate allows 15p in all, to one payee, as often as the agent
needs, for 15 minutes.

`run.ts` does this:

1. It makes a fresh payer key in memory, and the test tGBP faucet or your keystore funds it.
   It waits for 20p.
2. The person signs the open Payment Mandate and the open Checkout Mandate it references, with a
   throwaway P-256 key made by the kit's test helpers. The spend policy trusts that key in
   `mandates.keys`. A real person signs in their own wallet, and the kit only verifies.
3. It starts the [example seller](../x402-seller), which prices `GET /quote` at 5p.
4. The agent pays for three quotes under the mandate. The person named the payee in the
   mandate, so the mandate approves the first payment to the service and the guard asks nobody.
   The script checks that the owner was never asked. The x402.org facilitator settles
   each payment and pays the gas. The script checks each transfer on chain.
5. The agent restarts with a new spend guard on the same ledger. It asks for a fourth quote, and
   the guard refuses it with `details.constraint` set to `payment.budget`. Nothing is signed.
6. It checks that the payer paid 15p in all.

The last line is `ALL PASS`, or `FAILED`, and the script exits 1 on a failed check.

## Run it

```sh
pnpm agent:intent-mandate --pay-to <address>                       # the test tGBP faucet funds the payer
pnpm agent:intent-mandate --pay-to <address> --fund-from <account>  # cast sends it 20p from a Foundry keystore
```

With `--fund-from`, the keystore needs 20p of test tGBP and a little Base Sepolia ETH for that
one transfer. `npx -p @bcptechnologies/tgbp-kit tgbp-faucet <address>` sends test tGBP.

The log goes to stdout and to `base-sepolia-run.log` in this folder, or to the path `--log` names.
It shows the payee address and every transaction, so pay a test address you are happy to publish.
Set `BASE_SEPOLIA_RPC_URL` to use your own RPC endpoint instead of `https://sepolia.base.org`.

[Pay under an AP2 mandate](https://dev.tokenisedgbp.com/mandates) explains what the kit checks.
