# Session-key pilot

An agent pays an x402 seller in tGBP through an on-chain session key on Base Sepolia, and the
chain refuses every payment the session permission does not cover. ERC-7715 and ERC-7710 are
Drafts, so this runs on testnet only.

`run.ts` runs these steps and logs each transaction with its explorer link:

1. **Setup.** The owner's account becomes an EIP-7702 smart account on the Delegation Framework
   v1.3.0.
2. **Grant.** The owner signs an ERC-7715 session permission for the agent's key. It allows
   0.10 tGBP a day, to one payee, for an hour.
3. **Pay.** A local x402 seller offers the `erc7710` method. The agent pays it 5p, and a local
   copy of the kit's facilitator settles the payment.
4. **Refusals.** The script then sends four payments past the kit's checks, straight to the
   chain. Each must revert:
   - over the period cap
   - to a payee the list does not name, signed with the agent's key
   - after a second permission's 30-second expiry
   - after the owner revokes the first permission

The last line is `ALL PASS`, or the first check that failed.

## Run it

You need three Base Sepolia keys:

| Key | What it needs |
| --- | --- |
| `OWNER_PRIVATE_KEY` | ETH for 2 transactions, and 0.10 test tGBP from `npx -p @bcptechnologies/tgbp-kit tgbp-faucet <address>` |
| `AGENT_PRIVATE_KEY` | Nothing |
| `FACILITATOR_PRIVATE_KEY` | ETH for 5 redemptions |

`--payee` is any address other than the three keys.

```sh
OWNER_PRIVATE_KEY=… AGENT_PRIVATE_KEY=… FACILITATOR_PRIVATE_KEY=… \
  pnpm exec tsx examples/session-keys/run.ts --payee 0x… --log examples/session-keys/base-sepolia-run.log
```

`--rpc` or `TGBP_RPC_URL_BASE_SEPOLIA` sets the RPC. It defaults to `https://sepolia.base.org`.
`test/session-pilot.test.ts` runs the same script on a local chain that carries the Delegation
Framework code from Base Sepolia.
