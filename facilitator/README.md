# tGBP x402 facilitator

A Worker that runs the x402 reference facilitator (`@x402/core` and `@x402/evm` 2.33.0, pinned)
for tGBP on Base mainnet. It verifies and settles x402 payments in the `exact`, `upto` and
`batch-settlement` schemes, with the `eip2612GasSponsoring` extension. In `exact` and `upto` the
payer signs an EIP-2612 permit and a Permit2 transfer, and the facilitator submits both in one
transaction and pays its gas. In `batch-settlement` many small payments settle as one
transaction; see [Batch settlement](#batch-settlement).

| Path | Who | What |
| --- | --- | --- |
| `GET /supported` | anyone | the schemes, extensions and gas key address |
| `POST /verify` | bearer token | checks a payment without moving anything |
| `POST /settle` | bearer token | submits the payment on chain, or records a batch-settlement charge |
| `GET /batch-settlement/unsettled?payTo=<seller>` | bearer token | the seller's batch-settlement payments not yet settled |

## Rules

- **Gas-only key.** `FACILITATOR_PRIVATE_KEY` holds Base ETH for gas and never tGBP. The tGBP
  moves from the payer to the payee under the payer's own signatures, so the key never holds
  payer funds. It is separate from every `payTo` wallet.
- **Callers.** `/verify` and `/settle` need `Authorization: Bearer <FACILITATOR_AUTH_TOKEN>`, so
  no one else can spend the key's ETH. They take tGBP on `FACILITATOR_CHAIN` only. A payment in
  any other asset, network or scheme is refused before the facilitator reads the chain.
- **RPC.** `FACILITATOR_RPC_URL` is required, and the Worker refuses Base's public RPC on
  mainnet. It checks that the RPC reports the expected chain id before it builds the signer.
- **One instance.** A single Durable Object holds the signer and settles one payment at a time,
  so the key's nonces never race. It keeps x402's pending-settlement store in Durable Object
  storage. A settlement whose receipt timed out is found again by its tx hash after a restart,
  so a retry cannot broadcast it twice.
- **Low-gas alert.** Every 15 minutes a cron trigger reads the key's ETH balance. Below
  `MIN_GAS_ETH` (0.001 ETH) it posts `{"text": "…"}` to `ALERT_WEBHOOK_URL` and logs an error.
  It repeats at most every 6 hours while the balance stays low; a top-up re-arms it.
- **Agent credentials.** A payment can carry its agent's tGBP credential in the
  `tgbpAgentCredential` extension of its payload, as `{"credential": "<jwt>"}`. `/verify` and
  `/settle` then refuse it when the credential's signature does not verify against the issuer's
  JWKS, when it is expired or revoked, or when it does not name the payer's address. The reasons
  are `agent_credential_invalid`, `agent_credential_expired`, `agent_credential_revoked` and
  `agent_credential_payer_mismatch`. The revocation list is read again once it is 10 seconds old.
  When the list or the keys cannot be read, the payment is refused with
  `agent_credential_unverifiable`. `AGENT_CREDENTIAL_ISSUER` names the issuer; unset, it is
  `https://api.tgbp.io` on Base and `https://sandbox.tgbp.io` on Base Sepolia. A retry of a
  payment that already settled gets its success back, even from an agent revoked since.
- **Known gap: uncredentialed payments settle.** A payment with no credential still settles, and
  its settlement log line says `"credential": "uncredentialed"`. A revoked agent that leaves its
  credential off is not stopped here.
- **Known gap: no KYT screening.** The facilitator does not screen payers. tGBP's on-chain ban
  list still applies to every transfer.

A settlement used 154,419 gas on a Base mainnet fork. At 0.011 gwei that is about 0.0000017 ETH,
plus Base's L1 data fee.

## Batch settlement

x402's `batch-settlement` scheme is for a payer that makes many small payments to one seller,
such as an agent paying a penny per API call. Gas then grows with the number of claims, not the
number of calls.

- **Deposit.** The payer deposits tGBP into the scheme's escrow contract
  (`0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003` on Base and Base Sepolia) once, through
  Permit2. tGBP has no EIP-3009, so the seller's 402 must set `assetTransferMethod: "permit2"`.
- **Vouchers.** For each paid request the payer signs a voucher for its running total. The
  facilitator verifies it at once (signature, channel, escrow balance), so the seller serves at
  once. Nothing moves on chain.
- **Claim.** The facilitator claims a seller's latest vouchers, from every payer, in one
  `claimWithSignature` transaction. Up to 100 channels fit in one claim; more take one claim
  per 100. A claim updates the
  escrow's accounts and moves no tGBP.
- **Sweep.** A second transaction, `settle`, moves everything claimed for the seller out of
  escrow to the seller's `payTo`. One sweep covers every claim so far.

### Who keeps the vouchers

The spec has two modes, and the facilitator serves both.

- **Facilitator-managed** (`voucherManager: "facilitator"`). The facilitator keeps every
  voucher and the charged total per channel in Durable Object storage. It decides when to claim.
  The seller only calls `/verify` and `/settle`, as for any scheme. This mode needs
  `FACILITATOR_AUTHORIZER_KEY`, which signs claims as every managed channel's
  `receiverAuthorizer`. That key holds nothing and must not be the gas key; a `payTo` equal to
  it is refused. Use one `FACILITATOR_AUTHORIZER_KEY` per chain deployment, since that key can
  call the contract's `claim()` and `refund()` on every channel that names it.
- **Self-managed** (`voucherManager: "server"`). The seller keeps its vouchers, decides when
  to claim, and sends `claim` and `settle` to `/settle` itself. The facilitator only verifies and
  submits.

Without `FACILITATOR_AUTHORIZER_KEY` the facilitator advertises self-managed only.

### Limits

Each seller has three limits. `BATCH_SETTLEMENT_LIMITS` sets them as JSON, keyed by `payTo`,
with an optional `default` entry. Amounts are pounds as strings.

```json
{
  "default": { "claimAtGbp": "1", "claimAfterSecs": 3600, "maxUnsettledPerPayerGbp": "5" },
  "0xSellerPayTo": { "claimAtGbp": "0.25", "claimAfterSecs": 600 }
}
```

| Limit | Default | Effect |
| --- | --- | --- |
| `claimAtGbp` | £1 | claim once the seller's unsettled total, across its payers, reaches this |
| `claimAfterSecs` | 3600 | claim once the seller's oldest unsettled payment is this old |
| `maxUnsettledPerPayerGbp` | £5 | refuse a payer's next payment if what it owes the seller unsettled would pass this |

The first limit reached triggers the claim. A Durable Object alarm runs it, so a time limit
fires even when no payment arrives. A payment refused at the cap gets
`invalid_batch_settlement_evm_payer_unsettled_cap`. It also asks for a claim at once, and the
payer can pay again once that claim lands. The cap counts all of a payer's channels with one
seller. `claimAfterSecs` must be 60 to 43,200: half the one-day withdrawal delay below.

### Failure handling

- **A failed claim** leaves every payment in it unsettled. The facilitator splits a failed
  batch in halves until it finds the channel that cannot be claimed, so other payers still
  settle. It records the failure on that channel and tries again after a minute, then a minute
  more per attempt, up to an hour. A claim sent but not confirmed (`settlement_pending`) is not
  split. The next run reads the channel's claimed total from the chain first and, if the claim
  has not landed, sends it again; the contract treats the second claim as a no-op once the
  first lands. An unconfirmed claim counts as a failure. After three failures in a row, or any
  failure while the payer is withdrawing, it posts to `ALERT_WEBHOOK_URL`. A sweep that fails
  three times in a row does the same.
- **Money moved but not recorded.** If a deposit lands on chain and the facilitator
  then fails to record it, it logs and alerts with the transaction hash before it answers.
- **The seller sees what is unsettled.** `GET /batch-settlement/unsettled?payTo=<seller>`
  lists each channel with unsettled payments, each payment (time, amount, running total) and
  the last claim failure. The bearer token is the operator's: whoever holds it can read every
  seller's list, so give it only to resource servers you run.
- **Nothing settles twice.** A voucher signs for a running total, and the contract keeps each
  channel's claimed total, so a retried claim pays only the difference. A payment committed
  while a claim is in flight stays for the next claim. A repeated `/settle` of the same voucher
  is refused with `invalid_batch_settlement_evm_cumulative_amount_mismatch` and charges nothing.
- **A payer's escape hatch.** A payer can start a timed withdrawal of unclaimed escrow. The
  facilitator refuses a channel that does not commit to a one-day delay (`withdrawDelay`
  86,400 s), so every unsettled payment is claimed before a withdrawal can finish. When a
  payment arrives on a channel with a withdrawal pending, the facilitator refuses it and claims
  what the channel owes at once. Otherwise the time limit claims it, inside half the delay.
- **Refunds.** Managed channels bind the seller's refund key now. The seller's 402 sets
  `extra.refundAuthorizer` and the payer packs it into the channel. The facilitator refuses a
  managed channel without one. It does not offer `delegatedRefund`, because one bearer token
  cannot tell which seller opened a channel. The contract checks a refund against the
  facilitator's own key, so the facilitator refuses managed refunds
  (`invalid_batch_settlement_evm_managed_refund_unsupported`) until it signs them itself after
  checking the seller's consent. Meanwhile a payer's exit is the timed withdrawal.
- **The seller can act on chain directly.** The channel's receiver can call the contract's
  `refund()` and `claim()` itself, outside the facilitator's records. A direct refund gives up
  the seller's unclaimed charges. The facilitator reads a direct claim back from the chain at
  the channel's next payment and keeps a row of it.

### Choices the spec leaves open

- **Two transactions, not one.** The 50 payments of the Base Sepolia run settle in one claim
  transaction. Moving the tGBP to the seller is a second transaction, the sweep, which serves
  every claim before it. The spec keeps claim and settle apart, and the library has no call
  that joins them.
- **No claim attestation.** The spec says a managed facilitator SHOULD record each claim's
  payment counts in an ERC-8021 calldata suffix. It does not do this yet. The count is in each
  `/settle` response (`extra.chargeCount`) and in the unsettled list.
- **No managed refunds yet.** The facilitator refuses a refund on a managed channel until it
  signs refunds itself after checking the seller's consent. The channel binds the seller's
  refund key already, so refunds can be added without new channels. Meanwhile a payer's exit is
  the timed withdrawal.
- **No idle-channel refunds.** The facilitator does not refund idle channels on its own. A payer
  uses the timed withdrawal.

## Go live

`go-live.sh` deploys the Worker and sets its secrets. On the first run it makes the gas key
inside a pipe straight into the Worker secret. It funds the key from a Foundry keystore and
settles a first 1p payment through the demo. The keystore account needs a little Base ETH and
at least 1p of tGBP.

```sh
BASE_RPC_URL=<private Base RPC URL> ALERT_WEBHOOK_URL=<webhook URL> \
  facilitator/go-live.sh <foundry keystore account>
```

It prints the bearer token once. Resource servers send it through `HTTPFacilitatorClient`'s
`createAuthHeaders`, as `examples/x402-demo/demo.ts` does.

## Test it locally

Put the secrets in `facilitator/.dev.vars` (gitignored). Then run the Worker against an anvil
fork of Base:

```sh
anvil --fork-url https://mainnet.base.org --port 8546
npx wrangler@4.119.0 dev --cwd facilitator --test-scheduled
BASE_RPC_URL=http://127.0.0.1:8546 X402_FACILITATOR_TOKEN=<token> \
  pnpm x402:demo --chain base --pence 1 --facilitator http://127.0.0.1:8787 --pay-to <address>
```

`curl 'http://127.0.0.1:8787/__scheduled?cron=*/15+*+*+*+*'` runs the gas check. Use a fresh
key for the fork: anvil's built-in keys carry sweeper delegations on Base mainnet. The unit
tests are in `test/facilitator.test.ts`.
