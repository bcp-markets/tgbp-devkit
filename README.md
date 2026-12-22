# tgbp-devkit

Developer kit for tGBP, the tokenised British pound. This repo publishes
[`@bcptechnologies/tgbp-kit`](https://www.npmjs.com/package/@bcptechnologies/tgbp-kit): the tGBP token registry, helpers to
read balances, send transfers and watch incoming transfers on EVM chains and Solana, and a typed
client for the tGBP mint, redeem and swap API. The API client is also on PyPI for Python, as
[`tgbp-kit`](#python).

```sh
npm install @bcptechnologies/tgbp-kit viem                                  # EVM
npm install @bcptechnologies/tgbp-kit @solana/kit @solana-program/token    # Solana
npm install @bcptechnologies/tgbp-kit                                       # API client only
npm install @bcptechnologies/tgbp-kit viem @modelcontextprotocol/server zod # MCP server for agents
```

`viem`, `@solana/kit`, `@solana-program/token`, `@modelcontextprotocol/server` and `zod` are optional
peer dependencies: install only what you use.

This README describes `main`, which can be ahead of the latest npm and PyPI releases. The
[release notes](https://dev.tokenisedgbp.com/releases) list what each release contains.

## Documentation

Guides are at <https://dev.tokenisedgbp.com>: [quickstart](https://dev.tokenisedgbp.com/quickstart),
[Python](https://dev.tokenisedgbp.com/python) and [release notes](https://dev.tokenisedgbp.com/releases).
The Python package has its own [README](python/README.md).

## Token registry

```ts
import { getToken, listTokens } from '@bcptechnologies/tgbp-kit'

getToken('base')
// { chain: 'base', family: 'evm', network: 'mainnet', status: 'live', symbol: 'tGBP',
//   decimals: 18, chainId: 8453, address: '0x27f6…5287', explorerUrl: 'https://basescan.org' }

listTokens({ network: 'testnet' })      // live testnet deployments
listTokens({ includeRetired: true })    // also chains that have left the mesh
```

tGBP has **18 decimals on EVM chains and 9 on Solana**. Every helper takes and returns base units
as `bigint`. Use `parseAmount('12.50', token.decimals)` and `formatAmount(amount, token.decimals)` at
the edge of your app. `parseAmount` throws rather than rounding away digits the token cannot hold.

Retired chains, such as Gnosis, have `status: 'retired'` and a `retiredOn` date. `listTokens()`
leaves them out unless you pass `includeRetired: true`.

The registry is generated from the tGBP contracts repo, so it never relies on a hand-maintained
copy.

## Trust feed

The tGBP API signs an [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json),
naming the tGBP contract on each chain, and a
[reserves attestation](https://api.tgbp.io/api/v1/public/reserves/tgbp/attestation), giving the
reserves and the supply. Both are Ed25519 JWS in the flattened JSON serialization, signed with a key
in the [trust feed JWKS](https://api.tgbp.io/.well-known/tgbp-trust-feed-jwks.json). The manifest
expires an hour after signing and the attestation five minutes after. `verifyTrustFeed` fetches all
three and checks them before you trust an address or a figure:

```ts
import { verifyTrustFeed } from '@bcptechnologies/tgbp-kit'

const feed = await verifyTrustFeed({ chain: 'base', tokenAddress: '0x27f6…5287' })
if (!feed.ok) throw new Error(`tGBP trust feed: ${feed.reasons.join('; ')}`)
feed.attestation?.reserves_gbp // '19860724.41'
```

It checks that:

- the manifest comes from its own `issuer` origin, and its `jwks_url` and `reserves_attestation_url`
  are on that origin too (it follows no redirects)
- each document's EdDSA signature verifies against the JWKS, its `typ` and `type` name the right
  document, its `issuer` matches, and it has not passed `expires_at`
- `tokenAddress` is the manifest's contract for `chain`: in any case on EVM chains, exactly on Solana

`ok` is true only when every check passes and the attestation's `status` is `published`. A verified
`withheld` attestation comes back in `attestation`, with `ok` false and a reason naming the half held
back. A failed check, including a failed fetch, is returned in `reasons`; nothing throws. The default
is production. Pass `baseUrl: 'https://sandbox.tgbp.io'` for the sandbox, or `manifestUrl`, and
`fetch` and `now` to test.

## EVM

```ts
import { createPublicClient, createWalletClient, http } from 'viem'
import { base } from 'viem/chains'
import { parseAmount } from '@bcptechnologies/tgbp-kit'
import { getBalance, transfer, watchIncomingTransfers } from '@bcptechnologies/tgbp-kit/evm'

const publicClient = createPublicClient({ chain: base, transport: http() })
const walletClient = createWalletClient({ chain: base, transport: http(), account })

const { amount } = await getBalance({ publicClient, chain: 'base', owner: account.address })

const { hash } = await transfer({
  publicClient,
  walletClient,
  chain: 'base',
  to: '0x…',
  amount: parseAmount('25', 18),
})

const stop = watchIncomingTransfers({
  publicClient,
  chain: 'base',
  to: account.address,
  onTransfer: ({ from, amount, transactionHash }) => console.log(from, amount, transactionHash),
})
```

Before it signs, `transfer` reads the pause state, both parties' ban status and the sender's
balance. That way the common failures throw without spending gas.

## Solana

```ts
import { createSolanaRpc, createSolanaRpcSubscriptions } from '@solana/kit'
import { getBalance, transfer, watchIncomingTransfers } from '@bcptechnologies/tgbp-kit/solana'

const rpc = createSolanaRpc('https://api.mainnet-beta.solana.com')
const rpcSubscriptions = createSolanaRpcSubscriptions('wss://api.mainnet-beta.solana.com')

const { amount } = await getBalance({ rpc, chain: 'solana', owner: signer.address })

const { signature } = await transfer({
  rpc,
  rpcSubscriptions,
  signer,
  chain: 'solana',
  to: 'Recipient wallet address',
  amount: 25_000_000_000n, // 25 tGBP
})
```

`transfer` creates the recipient's associated token account when it does not exist yet, with the
sender paying the rent. It refuses a token account address as the recipient, because tokens sent
there could not be recovered. `prepareTransfer` builds and signs the same transaction without
sending it.

`watchIncomingTransfers` reports each increase in the owner's token account balance. Solana account
notifications do not carry the sender.

## Mint, redeem and swap API

`@bcptechnologies/tgbp-kit/api` calls the tGBP API with the API key you get at onboarding. It needs only `fetch`
(Node 20 or later). Run it on your server, and never send an API key to a browser. Staging keys
work against the sandbox, which runs on testnets and simulates bank transfers. Give each key only
the [permissions](#api-keys) its job needs.

```ts
import { createTgbpClient } from '@bcptechnologies/tgbp-kit/api'

const tgbp = createTgbpClient({ apiKey: process.env.TGBP_API_KEY, environment: 'sandbox' })

const mint = await tgbp.mints.create({
  customerId: 'customer_…',
  destinationAddress: '0x…',
  chain: 'sepolia',
  amount: { currency: 'GBP', value: 100 },
})
if (mint.status === 'created') {
  console.log(mint.data.bank_transfer_details) // pay this account, with this reference
  await tgbp.mints.simulatePayin(mint.data.id) // sandbox only
}

const redemption = await tgbp.redemptions.create({
  chain: 'sepolia',
  amount: { currency: 'GBP', value: 50 },
  bankId: 'bank_…',
})
// Then send the tGBP to redemption.data.burnAddress; GBP is paid out once the burn confirms.
```

`environment: 'production'` calls `https://api.tgbp.io`; `baseUrl` takes any other host. Each
method's argument and result types come from the API's OpenAPI spec, except `screenAddress`.

`tgbp.screenAddress({ chain: 'base', address: '0x…' })` screens an address before you send it
tGBP, and returns its `verdict` (`low`, `medium`, `high`, `ofac` or `unavailable`) with its risk
score and any sanctions designations. It takes mainnets only: a testnet answers 422
`unsupported_network`. Its types are written by hand until the published spec carries the endpoint.

The swap client converts between USDC and tGBP:

```ts
import { createTgbpSwapClient } from '@bcptechnologies/tgbp-kit/api'

const swap = createTgbpSwapClient({ apiKey: process.env.TGBP_API_KEY })
const { data: quote } = await swap.getQuote({ direction: 'USDC_TO_TGBP', usdcAmount: '100' })
const { data: balance } = await swap.getDepositBalance({ chainId: 'base' })
```

It defaults to production. For staging, pass the swap host from your onboarding pack as `baseUrl`.

### API keys

Each API key holds permissions: `read`, `write` or `admin`. `read` reads records and screens
addresses. Minting, redeeming and swapping need `write`, which includes `read`. `admin` manages
the account, and some calls, such as address screening, refuse a key that holds it. A key can
also hold named scopes, such as `kyb:read` and `kyb:write`, which grant one narrow action on top
of its permissions. A `write` key can also create, rotate and revoke any of the account's keys.

The dashboard creates keys with `read` and `write`. To create a read-only key, call the API with
a key that holds `write`. A new key can hold only permissions the calling key holds.

```sh
curl -X POST https://sandbox.tgbp.io/api/v1/api-keys \
  -H "x-api-key: $TGBP_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"label": "agent-read-only", "permissions": ["read"], "environment": "sandbox"}'
```

The response shows the new key once. `PATCH /api/v1/api-keys/<id>` changes a key's permissions,
and `DELETE /api/v1/api-keys/<id>` revokes it.

Keys start with `tgbp_live_`, `tgbp_sandbox_` or `tgbp_test_`. When a key with one of these
prefixes is pushed to a public repository, GitHub secret scanning reports it to tGBP. tGBP's
on-call team is paged, revokes a leaked production key and emails you to create a new one. If you
find a leaked key first, revoke it yourself.

### Idempotency and retries

Every call that creates a mint, redemption, swap intent or conversion sends an idempotency key.
The client generates one unless you pass `{ idempotencyKey }`, and returns it on the result.
A retry with the same key returns the first record and never creates a second one. Keys are 1 to
18 letters, digits, `_` or `-`, and last 24 hours. The swap API dedupes on the swap intent
instead: a swap intent's `id` returns the same intent, and a conversion that names the same
`intentId` returns that intent's one conversion.

The client retries a network error or a 5xx response up to 3 times, with backoff, and resends the
same key each time. It never retries a 4xx, including 429. It never retries a call that is unsafe
to repeat and has no key, such as `simulatePayin` or `cancelSwapIntent`. Set
`retry: { maxRetries, baseDelayMs }` to change this.

A create returns `status: 'created'` for a new record and `'replayed'` for an earlier one with
the same key. It returns `'pending_approval'` when your account needs a second person to approve
the action. Nothing exists until then, so do not retry.

Every request sends `User-Agent: tgbp-kit/<version>`. Browsers may drop that header.

### Python

[`tgbp-kit`](https://pypi.org/project/tgbp-kit/) on PyPI is the same API client for Python, in
[`python/`](python). It covers every operation above, with snake_case names, and its models are
generated from the same API spec. Amounts are `Decimal`, and a float raises `TypeError`.

```sh
pip install tgbp-kit
```

```python
import os
from decimal import Decimal

from tgbp_kit import TgbpClient

tgbp = TgbpClient(api_key=os.environ["TGBP_API_KEY"], environment="sandbox")
mint = tgbp.mints.create({
    "customerId": "customer_…",
    "destinationAddress": "0x…",
    "chain": "sepolia",
    "amount": {"currency": "GBP", "value": Decimal("100.00")},
})
```

See the [Python README](python/README.md) and the
[Python quickstart](https://dev.tokenisedgbp.com/python).

## Agents: MCP server, skills and spend policy

`tgbp-mcp` is an MCP server that lets an LLM agent read balances, send, mint, redeem and swap tGBP,
and pay x402 URLs in tGBP.
Every tool runs behind a **Know Your Agent spend policy**: a JSON file that denies anything it
does not allow. The [x402 client](#x402-payments) runs behind the same policy.

> **The policy is enforced client-side.** The kit checks it inside the MCP server's process,
> before it signs or calls the API. Anyone who holds the API key can do whatever its
> [permissions](#api-keys) allow, and anyone who holds the wallet key can move the wallet's
> funds, without the policy. Give the agent the MCP server only, never the keys themselves, and
> no shell or file access to the server's environment or its MCP config.

```json
{
  "version": 1,
  "expiresAt": "2027-12-31T23:59:59Z",
  "actions": ["balance", "transfer", "mint", "redeem", "swap", "x402"],
  "chains": ["sepolia"],
  "destinations": ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "bank_…"],
  "perTransferCap": "100.00",
  "dailyCap": "250.00",
  "redemptionApprovalAbove": "50.00",
  "x402": {
    "services": [
      { "match": "api.example.com", "category": "data" },
      { "match": "https://search.example.com/v1", "category": "search" }
    ],
    "categoryBudgets": { "data": "5.00", "search": "2.00" },
    "paymentsPerMinute": 10
  }
}
```

Every field shown is required, and an unknown field is an error, so a misspelt cap never leaves an
agent uncapped. `x402` is required only when `actions` allows `x402`. `x402.swapToUsdc`,
`x402.payeeRiskThreshold` and `x402.allowUnscreenedPayee` are optional. Amounts are pounds; tGBP
is worth £1 on every chain. A USDC swap amount counts as the same number of pounds.

| Field | What it refuses (`details.rule`) |
|---|---|
| `expiresAt` | Every action after this time. |
| `actions` | Any action not listed. |
| `chains` | Any registry chain key not listed. |
| `destinations` | Transfer and swap recipients, mint destinations, redemption bank ids and x402 payees not listed. EVM addresses match whatever their case. |
| `perTransferCap` | One transfer, mint, redemption, swap or x402 payment above this amount. |
| `dailyCap` | An action that would take the UTC day's total above this amount. |
| `redemptionApprovalAbove` | A redemption above this amount, unless a human approves it. |
| `mode` | Optional, `local` when absent: who signs payments, `local`, `custodial` or `session-key`. Under `session-key`, an x402 payment not made through the [session permission](#paying-through-a-session-key-testnet-pilot) passed to the client. |
| `x402.services` | An x402 payment to a URL no service matches. A host name (`api.example.com`) matches every https URL on that host's default port, and no other host, port or subdomain. An endpoint URL matches that scheme, host and port, at that path or below it. Where several match, an endpoint beats a host and the longest path wins. |
| `x402.categoryBudgets` | An x402 payment that would take its service's category over its budget in any rolling 24 hours. Every service's category needs a budget. |
| `x402.paymentsPerMinute` | An x402 payment after this many in any rolling minute, whatever the service. |
| `x402.swapToUsdc` | Optional, off when absent. `true` lets the x402 client [pay a seller priced in USDC](#paying-usdc-priced-sellers) by swapping tGBP. A policy that sets it without `swap` in `actions` does not load. |
| (`firstPayment`) | The first x402 payment to a service, unless a human approves it or a mandate the person signed names its payee. |
| `x402.payeeRiskThreshold` | Optional. An x402 payment to a mainnet payee the tGBP API screens at this risk or above: `high` (the default) refuses `high` and `ofac`, and `medium` refuses `medium` too. Throws `PAYEE_HIGH_RISK`. |
| `x402.allowUnscreenedPayee` | Optional, default `false`. An x402 payment to a mainnet payee the tGBP API could not screen is refused with `PAYEE_UNSCREENED`, unless this is `true`. |

A refused action returns `SPEND_POLICY_DENIED` with the rule, before anything is signed or sent.
The payee screen refuses with its own codes, `PAYEE_HIGH_RISK` and `PAYEE_UNSCREENED`, also
before anything is signed, and its `details.rule` names the field.

**Daily spend ledger.** The kit records every allowed transfer, mint, redemption, swap and x402
payment in an append-only JSON Lines file, before it signs or sends. Each entry records the time, the
action, the chain, the destination and the amount. An x402 entry also records the URL, without its
credentials or query string, the price in pence, the agent's reason, the service and category
it was filed under, and the payee screen (`screening`). `guard.budget()` reads the
day's spend and what is left under the daily cap. The other rules can still refuse an action within
it. An action that then fails stays counted, so
the ledger may overstate the day's spend but never understate it. If the ledger cannot be read or
written, every value-moving action is refused with `rule: 'ledger'`. A lock file stops two
processes that share a ledger from both spending the last of the cap. The kit never breaks a lock
on its own: if a process dies holding `<ledger>.lock`, actions are refused until you delete it.

**Signed receipts.** `tgbp_x402_pay` also writes a signed receipt for every payment the policy
decides, to `<ledger file>.receipts.jsonl`, and a second record with each allowed payment's outcome.
Each line is signed with an Ed25519 key the server makes on the first payment, kept in
`<policy file>.receipt-key.pem` (keep it as private as the wallet key), and carries the hash of
the line before. Each receipt carries the payee screen, so a payment refused for its payee's
risk is recorded with the verdict. `verifyLedger` finds an
edited, deleted or reordered line. A paid call returns `receipt.id` and `receipt.sig`. The fields,
and how they map to Mastercard Verifiable Intent, are on the
[receipts page](https://dev.tokenisedgbp.com/receipts).

**Re-running a ledger.** The ledger stores each spend policy once, in a signed `rules` record,
with the policy's SHA-256 as its version. Each receipt names that version in
`authority.policy_hash`. Its `inputs` record what the guard decided from beyond the policy: the
amount, when it checked the expiry, what the spend ledger held, the credential's status, the
owner's answer and any mandate's verdict.

`verifyLedger` re-runs each decision, refused or allowed, on those inputs under the rule set it
names. It names the first receipt whose recorded decision differs. It reads only the ledger and
the public key, with no network; from a shell, run
`tgbp-receipts verify <receipt ledger> <public key PEM>`. The re-run takes the inputs as given,
so it proves each decision follows from its rules and inputs, not that the inputs are true.

**AP2 mandates.** Give `tgbp_x402_pay` a `mandate`, an AP2 v0.2 Checkout or Payment Mandate the
person signed, and a payment must fit the mandate as well as the policy. The policy's
`mandates.keys` lists the public keys whose mandates it accepts; without it, a payment with a
mandate is refused. A refusal names `rule: 'mandate'` and the constraint in `details.constraint`,
and the receipt names the mandate. A mandate whose signer named the payee approves the first
payment to its service, so the owner is not asked. One open Payment Mandate with a `payment.budget` and a
`payment.agent_recurrence` covers a whole task, as v0.1's Intent Mandate did (v0.2 defines only
[Checkout and Payment Mandates](https://ap2-protocol.org/ap2/specification/)): the guard counts
the payments it allowed under the mandate from its ledger, so a restart on the same ledger
cannot reset it. See
[pay under an AP2 mandate](https://dev.tokenisedgbp.com/mandates) and
[`examples/intent-mandate`](examples/intent-mandate).

**Human approval.** A redemption above `redemptionApprovalAbove` asks the human through the MCP
client ([elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation)).
A "no", no answer before the timeout, and a client that cannot ask all refuse it. A timeout never
approves. The threshold applies to each redemption; the daily cap bounds what several smaller
ones can add up to. On a 2025-era connection the server asks in the middle of the call. On protocol
2026-07-28 the call returns `input_required` instead, and nothing is signed, sent or counted until
the client calls again with the human's answer. That answer approves only the action it was asked
about, counts once, and is refused once the approval timeout has passed. The same process must
receive both rounds, so a host that spreads one connection's calls across processes cannot approve.
On either protocol the server trusts the MCP client to pass on the human's answer: use a client
that asks the human itself, never one that lets the agent answer.

The transfer, mint, redeem, swap and x402 pay tools carry
`_meta["anthropic/requiresUserInteraction"]: true`, so a client that honours it asks the human
before every call, even in a mode that runs other tools unprompted.

The first x402 payment to each service waits for a human too: through the MCP client for
`tgbp_x402_pay`, and through the guard's `approver` for the x402 client. Once
the ledger records a payment to a service, its category budget and the per-minute limit decide
alone. Without an approver, the first payment to every service is refused with
`rule: 'firstPayment'` and a message that says `approval required`. The ledger marks the
approved payment `"firstPayment": true`. A payment under an AP2 mandate whose signer named its
payee needs no human: the mandate is the approval, the ledger marks it `"mandateApproved": true`,
and its receipt names `rule: 'mandate'`. A `tgbp_x402_pay` call stops after 45 seconds, so a
client that asks the human during the call gives them that long. A cancel before the human
answers pays and records nothing, and the next call asks again.

### Running the server

```json
{
  "mcpServers": {
    "tgbp": {
      "command": "npx",
      "args": ["-y", "-p", "@bcptechnologies/tgbp-kit", "-p", "viem@2", "-p", "@modelcontextprotocol/server@2", "-p", "zod@4", "tgbp-mcp"],
      "env": {
        "TGBP_POLICY_FILE": "/path/to/spend-policy.json",
        "TGBP_API_KEY": "…",
        "TGBP_EVM_PRIVATE_KEY": "0x…",
        "TGBP_RPC_URL_SEPOLIA": "https://…"
      }
    }
  }
}
```

| Variable | Use |
|---|---|
| `TGBP_POLICY_FILE` | The spend policy. Required. |
| `TGBP_LEDGER_FILE` | The spend ledger. Default `<policy file>.ledger.jsonl`. The submission journal sits beside it. |
| `TGBP_API_KEY` | Enables mint, redeem and swap, which need `write`, and x402 payee screening, which needs `read`. |
| `TGBP_ENVIRONMENT` | `sandbox` (default) or `production`. |
| `TGBP_SWAP_BASE_URL` | The swap host. Production uses its own; the sandbox needs this set to swap. |
| `TGBP_EVM_PRIVATE_KEY` | The agent's own wallet, holding only what it may spend. Enables balance, transfer, redeem and x402 pay. |
| `TGBP_RPC_URL_<CHAIN>` | An RPC URL for each chain: the chain key in capitals, `-` as `_`, e.g. `TGBP_RPC_URL_ARBITRUM_SEPOLIA`. |
| `TGBP_APPROVAL_TIMEOUT_SECONDS` | How long a redemption waits for a human. Default 300. |

**Choose the keys for the agent.** Give the server a [read-only API key](#api-keys) by default.
With it, `tgbp_mint`, `tgbp_redeem` and `tgbp_swap` fail with 403 before anything moves. Use a key
with `write` only when the agent must mint, redeem or swap: it can also create, rotate and revoke
the account's keys. `TGBP_EVM_PRIVATE_KEY` can move
everything in its wallet, and the spend policy runs in the same process. Create a wallet for the
agent alone and keep in it only what the agent may spend. Never use a treasury key or a key
whose wallet holds customer funds.

The tools are `tgbp_policy`, `tgbp_balance`, `tgbp_transfer`, `tgbp_mint`, `tgbp_redeem`,
`tgbp_swap` and `tgbp_x402_pay`. On-chain actions run on EVM chains. `tgbp_redeem` creates the redemption, then
burns the tGBP by sending it to the redemption's burn address, but only when the API's redemption
is `pending` and matches the chain, amount and bank account asked for.
`tgbp_swap` registers a swap intent, a firm quote, then converts the deposit that fills it. Never
fund the swap deposit address before the intent exists: the swap API neither converts nor returns
a deposit that no intent expects. Until the deposit confirms, `tgbp_swap` fails with the exact
amount to send, the address to send it from (the recipient), the deposit address and the deadline.
Send it once, then call `tgbp_swap` again with the same inputs to convert that intent. A second
deposit is never converted, so a retry before the first confirms says to wait. `minOut` is checked against the
intent's quote, and an intent that pays less is cancelled. `tgbp_mint` and `tgbp_swap` take an
optional `idempotencyKey`: after an ambiguous failure, retry with the key from the error to get the
first record back. For a swap the key is the intent's id, so it is 6 to 18 characters.

**Tasks.** On a 2026-07-28 connection whose client declares the MCP tasks extension
(`io.modelcontextprotocol/tasks`), `tgbp_mint`, `tgbp_redeem` and `tgbp_swap` return a task handle
as soon as the spend policy allows the action. The client polls `tasks/get` until the task is
`completed`, with the same result the tool returns without tasks, or `failed`. A failed task's
`error.data` carries the kit's error code, the API's `requestId` when the API answered, and the
`idempotencyKey` that was sent. Any approval the policy needs is settled before the task starts,
so a refusal comes back on the call and never as a task. A submitted task cannot be cancelled. Other
clients get the result on the call itself.

**Tasks end with the client.** `tgbp-mcp` runs over stdio and keeps tasks in memory, so its tasks
end when the client exits or the server stops. A retry with the same inputs is still safe for a
mint, a redemption or a swap. Before it sends one, the server saves the request's idempotency key to the
submission journal, `<ledger file>.submissions.jsonl`, keyed by the request's inputs. A retry with
the same inputs resends that key, and the API returns the first record instead of creating a second.
The key stays saved until the API returns the record and, for a task, the client reads it; after
that, the same inputs count as a new request with a new key. After a failure the key stays saved, so
a retry resends it. A saved key is reused for 24 hours, as long as the API keeps it. A swap's saved
key is its swap intent's id: a retry finds the same intent, and the swap API converts an intent at
most once. An intent that expired or was withdrawn (a cancel withdraws it) frees the inputs, so the
next swap with them registers a new intent. One that failed may hold a deposit, so a swap with the
same inputs is refused for 24 hours; a human checks the intent and its deposit. A swap whose intent
had already converted returns that conversion, marked `replayed`.

**A burn record needs a human.** Once a redemption exists, the server records its burn before
sending it. If the server stops during the burn, or the burn fails in a way that may have sent it,
every redeem with the same inputs is refused, because a second burn would destroy the tGBP twice.
The same holds when a task's burn confirmed but the client never read the result; the refusal then
names the transaction. The refusal names the redemption and its burn address. Check that burn on
chain. If it arrived, the redemption pays out. If it never arrived, cancel the redemption, then
redeem with a different `reference`. A burn that failed before it was sent, such as for too little
balance, frees the inputs instead: a retry creates a new redemption, so cancel the first one.

`tgbp_x402_pay` takes `url`, `maxPence`, `reason` and an optional `estimate`. It sends a GET to
the URL and pays its x402 price in tGBP on Base Sepolia from the agent's wallet, through the
[x402 client](#x402-payments), then returns the service's status and the first 20 kB
of its response with the settlement. A URL that does not ask for payment returns its status
only, and a call that takes longer than 45 seconds fails. A price above `maxPence` is refused before
anything is signed. With `estimate: true` it returns the price and whether it fits `maxPence`,
signs nothing and records nothing; a payment needs a `reason`, which the spend ledger records.
The tool screens the payee as the [x402 client](#payee-screening) does, through the API client
`TGBP_API_KEY` configures; a Base Sepolia payee is not screened, and the result's `screening`
says `skipped`. The policy must allow `x402` on `base-sepolia`, the payee, and the URL's service in
`x402.services`. The tool checks the service before it sends any request: a URL that no listed
service matches is refused with `SPEND_POLICY_DENIED`. An estimate also refuses a redirect, and
a payment follows one only to a URL on a listed service. The tool needs
`TGBP_EVM_PRIVATE_KEY`, `TGBP_RPC_URL_BASE_SEPOLIA`, and the `@x402/core` and `@x402/evm`
packages: add `"-p", "@x402/core@2", "-p", "@x402/evm@2"` to the `npx` arguments above. The other
tools run without them. The server fetches the listed services from the machine it runs on, so run
it where that is acceptable.

### Skills

`skills/` holds an agent skill for each action (`tgbp-balance`, `tgbp-transfer`, `tgbp-mint`,
`tgbp-redeem`, `tgbp-swap`, `tgbp-x402-pay`). Each one tells the agent how to use the tool, and what
to do when the policy refuses: report the rule and stop. `tgbp-x402-charge` tells it how to price
an Express route in pence of tGBP with the [x402 middleware](#x402-payments). Every
example runs on testnet.

In Claude Code, install them all as a plugin:

```
/plugin marketplace add bcp-markets/tgbp-devkit
/plugin install tgbp-kit@tgbp-devkit
```

The plugin adds the skills only. Add the `tgbp-mcp` server yourself, as above, so that its keys
stay in your own config. For any other agent, copy the skills into its skills directory. They ship
in the npm package too.

**Served over MCP.** `tgbp-mcp` declares the MCP skills extension (`io.modelcontextprotocol/skills`)
and serves `tgbp-build-integration` at `skill://tgbp-build-integration/SKILL.md`. That skill tells
the agent how to write a sandbox integration in your own codebase with this kit: mints, redemptions,
webhooks and status. A client that supports skills finds it through `skills/list`. Any other client
gets the same tools as before; it also sees the server's `resources` capability and the skill's
resource template.

### Using the policy without MCP

`@bcptechnologies/tgbp-kit/agent` needs `viem`.

```ts
import { createAgentActions, createSpendGuard, loadSpendPolicy } from '@bcptechnologies/tgbp-kit/agent'

const guard = createSpendGuard({
  policy: await loadSpendPolicy('spend-policy.json'),
  ledgerPath: 'spend-policy.ledger.jsonl',
  approver: async (request, signal) => askYourHuman(request, signal), // true only on a yes
})
const agent = createAgentActions({ guard, api: tgbp, evm: () => ({ publicClient, walletClient }) })
await agent.transfer({ chain: 'sepolia', to: '0x…', amount: '25.00' })
```

### Revoking an agent

An agent can carry the credential the tGBP API issues it, a JWT that names its client and the
wallets it pays from. Pass it to the guard, and every action that moves value first asks the API
for its status:

```ts
const guard = createSpendGuard({
  policy: await loadSpendPolicy('spend-policy.json'),
  ledgerPath: 'spend-policy.ledger.jsonl',
  agentCredential: process.env.TGBP_AGENT_CREDENTIAL,
})
```

Once the client revokes the agent (`POST /api/v1/agents/<agent id>/revoke`), the guard refuses
within 15 seconds with `AGENT_REVOKED`, before anything is signed. It reuses a status answer for
at most 10 seconds (`credentialStatusCacheMs`). The spend ledger records each refusal as an
`agent-revoked` record, and each allowed action with the credential's id. When the API cannot be
reached, the guard refuses with `SPEND_POLICY_DENIED`, rule `agentCredential`, unless the policy
sets `allowUnreachableCredentialStatus: true`. The ledger then marks the action `unreachable`.

The tGBP facilitator checks the credential a payment carries in its `tgbpAgentCredential`
extension, so a revoked agent's payment does not settle there either.
[Revoke an agent](https://dev.tokenisedgbp.com/revoke-an-agent) covers what the agent sees and
what a revocation does not stop.

## x402 payments

[x402](https://x402.org) lets an HTTP API charge per request in a stablecoin, so an agent can pay
for a call without an account or an API key. `@bcptechnologies/tgbp-kit/x402/server` prices an Express route in
pence of tGBP. `@bcptechnologies/tgbp-kit/x402/client` pays such a route. Both run on Base Sepolia and
on [Solana devnet](#x402-on-solana-devnet) with test tGBP, through the free public facilitator at
`https://x402.org/facilitator`.

```sh
npm install @bcptechnologies/tgbp-kit viem @x402/core @x402/evm @x402/extensions @x402/express express  # server
npm install @bcptechnologies/tgbp-kit viem @x402/core @x402/evm                                          # client
```

```ts
import express from 'express'
import { tgbpPaymentMiddleware } from '@bcptechnologies/tgbp-kit/x402/server'

const app = express()
app.use(
  tgbpPaymentMiddleware({
    routes: { 'GET /quote': { pence: 5, payTo: '0xYourAddress', description: 'A quote' } },
  }),
)
app.get('/quote', (req, res) => res.json({ quote: '…' }))
```

```ts
import { createSpendGuard, loadSpendPolicy } from '@bcptechnologies/tgbp-kit/agent'
import { createTgbpPaymentFetch } from '@bcptechnologies/tgbp-kit/x402/client'

const guard = createSpendGuard({
  policy: await loadSpendPolicy('spend-policy.json'), // allows "x402" on "base-sepolia"
  ledgerPath: 'spend-policy.ledger.jsonl',
  approver: async (request, signal) => askYourHuman(request, signal), // a first payment no mandate approves
})
const pay = createTgbpPaymentFetch({ publicClient, walletClient, maxPencePerRequest: 10, guard })
const { response, settlement } = await pay('https://api.example.com/quote', undefined, {
  reason: 'a quote the user asked for',
})
console.log(await response.json(), settlement?.transaction) // the Base Sepolia tx hash
console.log(await guard.budget()) // { day, dailyCap, spent, remaining }, in pounds
```

Every payment runs through the [spend policy](#agents-mcp-server-skills-and-spend-policy) before
it is signed. The policy must allow the `x402` action, the chain and the payee, and must list the
URL's service in `x402.services`. The price counts against `perTransferCap`, the same `dailyCap`
as the agent's transfers, mints, redemptions and swaps, and the service's category budget. The
first payment to a service waits for the guard's `approver`, unless an AP2 mandate the person
signed names its payee. Each call needs a `reason` of at
most 500 characters, which goes into the spend ledger with the URL, the price in pence and the
payee. Without one, the call throws
`RangeError` before it sends any request. A refusal throws `SPEND_POLICY_DENIED` and signs nothing,
and so does a ledger that cannot be read or written (`rule: 'ledger'`). Pass `receipts`, a
`ReceiptLedger`, to write a [signed receipt](https://dev.tokenisedgbp.com/receipts) for every
payment the guard decides; a payment whose receipt cannot be written is refused with
`rule: 'receipts'`. Pass `mandate` in the call's context to pay only within an
[AP2 mandate](https://dev.tokenisedgbp.com/mandates).

### Payee screening

Before it asks the guard, the client screens the offer's `payTo` through the tGBP API's address
screening endpoint, with the API client you pass as `api`. It screens every x402 payment: in tGBP
on EVM or Solana, and in USDC to a [USDC-priced seller](#paying-usdc-priced-sellers).

```ts
import { createTgbpClient } from '@bcptechnologies/tgbp-kit/api'

const api = createTgbpClient({ apiKey: process.env.TGBP_API_KEY, environment: 'production' })
const pay = createTgbpPaymentFetch({ publicClient, walletClient, maxPencePerRequest: 10, guard, api, token })
```

| Screen | What the client does |
|---|---|
| `low` | Pays. |
| `medium` | Pays, unless the policy sets `x402.payeeRiskThreshold: "medium"`. |
| `high`, `ofac` | Throws `PAYEE_HIGH_RISK`. |
| `unavailable` | Throws `PAYEE_UNSCREENED`, unless the policy sets `x402.allowUnscreenedPayee: true`. |
| `skipped` | The token's chain is a testnet, so the payee is not screened. Pays. |

A screen is `unavailable` when the API could not screen the payee, answered an error (a 422
`unsupported_network`, a 429 or a 5xx), or gave no answer, and when no `api` is passed on a
mainnet. **So a client with no `api` refuses every mainnet payment unless the policy allows
unscreened payees.** An answer the kit cannot read, or one for another address or chain, is
`unavailable` with `unreadable: true` and refused with `PAYEE_UNSCREENED` even when the policy
allows unscreened payees; a `high` or `ofac` verdict refuses with `PAYEE_HIGH_RISK` however the
rest of the answer reads. Whether the chain is a testnet, and which chain the API screens, come
from the registry entry for the token's `chainId` (its `cluster` on Solana), not its `chain` or
`network` labels, and a chain the registry does not know is screened as a mainnet. A refusal signs nothing and
reserves nothing from the caps, and `error.details.screening` carries the screen. With no
`receipts`, a payee refusal is recorded only in the thrown error. The spend ledger entry, the receipt (a refusal
included) and the paid result's `screening` all record it: the verdict with the risk score, direct
hit, sanctions designations and screen time; `skipped` with `reason: "testnet"`; or `unavailable`
with the error and whether the policy `allowed` the payment. The API answers the same address
from a one-hour cache.

tGBP supports EIP-2612 `permit` but not EIP-3009, so payments use the x402 exact scheme's
Permit2 method. The route also offers the `eip2612GasSponsoring` extension. With it, the payer
signs two messages: an EIP-2612 permit that lets Permit2 move the price, and the Permit2 transfer
itself. A facilitator that supports the extension submits both in one transaction and pays the
gas, so **the payer needs test tGBP but no ETH**. The x402.org facilitator supports it on Base
Sepolia. The middleware uses x402.org by default, so a mainnet token needs a `facilitator`
passed in. The middleware trusts the facilitator's report that a payment settled.

The route's response goes out only after the payment settles. The middleware answers:

| Settlement | Answer |
|---|---|
| Confirmed | The route's response, with the settlement in the `PAYMENT-RESPONSE` header. |
| Pending, or the facilitator gave no answer | `503` with `Retry-After`, and not the route's response. Retry with the same payment header, not a new payment. |
| Already settled for an earlier request | `402` with `payment_already_settled`. One payment buys one response. |
| Failed | `402` with the facilitator's reason. |

A payment is its payer and Permit2 nonce, so each payment settles at most once. Once a payment has
been pending, or a refusal names its transaction, it stays pending until it settles, because that
refusal does not prove nothing moved on chain. The route handler runs again on each retry, so make a paid route safe to run
more than once. The middleware remembers payments in its own process, so send a buyer's retries
to the instance that took the payment.

Before it signs, the client reads the token's pause state, the ban status of payer and payee,
and the payer's balance. It throws `TOKEN_PAUSED`, `ADDRESS_BANNED` or `INSUFFICIENT_BALANCE`
without signing anything. These checks are best effort, because the state can change before the
payment settles. The client also refuses to sign, with `PAYMENT_OVER_LIMIT` or
`PAYMENT_NOT_OFFERED`, when:

- the price is above `maxPencePerRequest`, or above the call's own `maxPence` when it passes one
- the offer is not the exact scheme's Permit2 method under tGBP's EIP-712 domain
- the payment would stay valid for longer than 600 seconds
- the 402 came from a different origin after a redirect

The first, unpaid request follows a redirect only to a URL on one of the spend policy's x402
services. A redirect anywhere else throws `SPEND_POLICY_DENIED` before any request reaches it. A
browser fetch hides a redirect's target, so there a redirect throws `PAYMENT_NOT_OFFERED`.

One payment fetch pays one request at a time, because payments signed at once would share a
permit nonce.

`quoteTgbpPayment(url)` reads a route's price without paying: it sends the request once and
returns the tGBP offer's `amount` in base units, `payTo` and `network`, or `free: true` when the
route does not answer 402. It signs nothing and does not ask the spend guard.

A seller whose settlement is still pending answers 503 with `Retry-After`. The client waits as
told and resends the same signed payment, never a new one, until it settles or reaches the
payment's deadline. Later calls on the same payment fetch wait meanwhile. A payment still pending
at its deadline throws `PAYMENT_UNCONFIRMED` with `error.details.transaction`, the hash the seller
reported: check it on chain before you pay again. A seller that answers `payment_already_settled`
throws `PAYMENT_ALREADY_SETTLED`: the seller reports the payment went through, but this call got
no response for it. Check the payer's balance, and do not pay for it again while it shows the
payment.

A cancel before the paid request goes out throws the signal's reason, and nothing leaves the
process. Once the paid request is sent, the client throws `PAYMENT_REFUSED` or
`PAYMENT_UNCONFIRMED` for any outcome other than a reported settlement. **Neither proves the payment did not happen.** The signature can still
settle until `error.details.deadline` (Unix seconds). Check the payer's balance, or wait for the
deadline, before you retry. A retry before then may pay twice. The `settlement` the client returns
is what the facilitator reported, so read its transaction receipt before you treat it as final.

[`examples/x402-seller`](examples/x402-seller) is a paid API that charges 5p per call.
[`examples/x402-demo`](examples/x402-demo) runs the whole flow on Base Sepolia: an agent pays that
seller 5p for an API call from a wallet that holds no ETH.
[`examples/agent-showcase`](examples/agent-showcase) runs a fuller flow: an agent tops up its
wallet, then books two deposits under its spend rules, one over x402 and one with a single-use
card bought in tGBP for a merchant that takes only cards.

### Paying USDC-priced sellers

A seller that offers no tGBP payment but prices in USDC can still be paid: the client swaps the
payer's tGBP to USDC through the [swap API](#mint-redeem-and-swap-api) at payment time, then pays
the seller in USDC. It is off by default. To turn it on:

- set `"swapToUsdc": true` under `x402` in the spend policy
- allow the `swap` action and the `base` chain, and list the payer's own address in
  `destinations`, because the swap pays the USDC to the payer
- pass tGBP on Base mainnet as `token`, and a swap client as `usdcSwap`
- pass an API client as `api`, so the client can [screen the seller](#payee-screening): on Base
  mainnet a client with no `api` refuses every seller unless the policy allows unscreened payees

```ts
import { getEvmToken } from '@bcptechnologies/tgbp-kit'
import { createTgbpClient, createTgbpSwapClient } from '@bcptechnologies/tgbp-kit/api'

const pay = createTgbpPaymentFetch({
  publicClient, // both clients on Base mainnet
  walletClient,
  maxPencePerRequest: 10,
  token: getEvmToken('base'),
  guard,
  api: createTgbpClient({ apiKey: process.env.TGBP_API_KEY, environment: 'production' }),
  usdcSwap: { swap: createTgbpSwapClient({ apiKey: process.env.TGBP_API_KEY }) },
})
```

It works on Base mainnet only: the kit supports no other chain for this. The seller's offer must
be USDC on Base through EIP-3009, the x402 exact scheme's default for USDC. A tGBP offer always
wins when the seller makes both, and a seller whose tGBP offer the client refuses is not paid in
USDC instead. A refused USDC offer sets `error.details.usdcRefusedBecause` on
`PAYMENT_NOT_OFFERED`. A payment made under an AP2 `mandate` never pays a USDC price: mandates are
denominated in GBP, so the client refuses it before any quote or swap.

For each payment the client takes a swap quote first, then [screens the seller](#payee-screening)
as it screens a tGBP payee: a seller it refuses gets no swap, no deposit, no reserve from the caps
and no signature, and its refused receipt carries the screen. Then the spend guard checks the
price's pound value at the quote's rate against `perTransferCap`, `dailyCap`, the category budget and the other x402
rules. A price over any of them is refused before any swap. **Each USDC payment counts against
the daily cap at its pound value, on the day it is paid**, so USDC from anywhere, swapped by the
kit or not, meets the daily cap.

The client then spends the USDC the payer already holds, and swaps tGBP only for the shortfall,
at least the swap service's minimum. The tGBP it deposits, with the firm quote's buffer and any
minimum, must fit `maxPencePerRequest`, or the client refuses it before it registers a swap. The
guard checks that swap as a `swap` action against the caps at its tGBP cost, on top of what the
day has already spent. **The daily cap counts the swap's tGBP until its USDC has arrived.** From
then the tGBP is USDC the agent still holds, and the payment that spends the USDC counts. A swap
that ended without converting, or that an operator closed, stays counted. The payer sends
the tGBP to the swap deposit address, so it needs a little ETH on Base for gas. The spend ledger
records both legs: the tGBP spent, the deposit, the USDC paid, the rate, the swap intent and the
seller's settlement transaction.

A swap the swap API reports `converted` has not yet delivered: the USDC reaches the payer later.
So the client reads the payer's USDC balance until it shows the swap's USDC: the balance before
the deposit, plus the USDC the swap buys, less the USDC payments settled since. Only then does it
record the swap converted and pay.

The swap must convert, and its USDC arrive, within the seller's payment window, its
`maxTimeoutSeconds` counted from the 402. If they have not, the client pays nothing and throws
`SWAP_NOT_READY`, with `error.details.swapIntentId`, `error.details.depositTransaction` and the
status it read. The USDC that swap delivers stays in the wallet, and the ledger records the swap
as not ready. The client keeps one swap open at a time: the next USDC payment reads that swap
first. While it is still converting, or its USDC has not arrived, the payment waits on it rather
than start a second. Once its USDC arrives, the payment spends it.

If the swap ended without converting after its deposit was sent, the payment throws `SWAP_FAILED`
with the status it ended in, and the swap stays open: the deposit may already have arrived, and
awaits the swap service's refund. No USDC payment starts a swap until an operator checks the
intent and the refund, then closes the swap:

```ts
import { closeSwap } from '@bcptechnologies/tgbp-kit/x402/client'

await closeSwap({ guard, swapIntentId, reason: 'deposit refunded' })
```

`closeSwap` appends a `swap-closed` record, and the payment after it swaps afresh. It also closes a
swap whose USDC never arrives, or whose status the swap API cannot read for good. A swap that
ended before any deposit was sent closes by itself.

`pnpm x402:usdc-swap --url <endpoint> --pay-to <seller address>` runs one live payment on Base with
every cap at £1, and writes `examples/x402-usdc-swap/run-log.md`,
on failure too. Its spend ledger, `examples/x402-usdc-swap/ledger.jsonl` unless `--ledger` names
another, persists between runs: keep it, because a swap one run leaves open is settled by the
next.

Swap time in a live run: not yet measured.

### Paying through a session key (testnet pilot)

A session key caps an agent on chain. The owner's smart account grants the agent's key a session
permission: tGBP only, an amount per period, listed payees and an expiry. The chain then refuses
any other payment, even one signed with a stolen agent key. It uses ERC-7715 and ERC-7710 on the
MetaMask Delegation Framework v1.3.0. Both standards are Drafts, so use it on Base Sepolia only.
[Signing modes](https://dev.tokenisedgbp.com/signing-modes) compares it with a local key and a
custodial signer.

```ts
import {
  grantSessionPermission,
  sessionPermissionRequest,
  upgradeToSmartAccount,
} from '@bcptechnologies/tgbp-kit/evm'

// The owner, once: point the account at the DeleGator by EIP-7702, then grant.
await upgradeToSmartAccount({ publicClient, walletClient: ownerWallet })
const permission = await grantSessionPermission({
  publicClient,
  walletClient: ownerWallet,
  request: sessionPermissionRequest({
    token: TGBP_BASE_SEPOLIA,
    owner: ownerWallet.account.address,
    agent: agentAddress,
    periodAmount: parseUnits('1', 18), // per day
    periodDuration: 86_400,
    expiry: Math.floor(Date.now() / 1000) + 7 * 86_400,
    payees: [sellerAddress],
  }),
})

// The agent: a policy with "mode": "session-key", and its own key as the wallet.
const fetchPaid = createTgbpPaymentFetch({
  publicClient,
  walletClient: agentWallet,
  maxPencePerRequest: 10,
  guard,
  sessionPermission: permission,
})
```

The permission is JSON, in ERC-7715's response shape, so the owner can hand it to the agent as a
file. The client pays only offers with the `exact` scheme's `erc7710` method. Before it signs, it
refuses with `SPEND_POLICY_DENIED` a payment the permission no longer covers. A seller offers the
method with `sessionKeys: true` in `tgbpPaymentMiddleware`, and the kit's facilitator settles it.
`revokeSessionPermission` ends the permission on chain, and `readSessionPermission` reads what is
left this period. [`examples/session-keys`](examples/session-keys) runs the whole pilot on Base
Sepolia with a run log.

### MPP payments

The example seller also answers the [Machine Payments Protocol](https://mpp.dev) (MPP). Its
unpaid 402 offers x402 terms in `PAYMENT-REQUIRED` and an MPP challenge in
`WWW-Authenticate: Payment`. MPP's stock `evm` method signs an EIP-3009 authorization, which tGBP
does not support, so the seller defines a custom MPP method, `tgbp`, in
[`examples/x402-seller/mpp.ts`](examples/x402-seller/mpp.ts). Its credential carries the same
Permit2 payment and EIP-2612 permit as x402, and the same facilitator settles it. Both protocols
share one record of payments, so a payment that bought a response over one is refused over the
other. `pnpm x402:demo --pay-to <address> --mpp` pays the seller over MPP on Base Sepolia. The
method is example code, not part of the published kit, and its client side has no spend policy.

### x402 on Solana devnet

Pass `TGBP_SOLANA_DEVNET` as the token to charge in the tGBP SPL mint, which has 9 decimals, so
5p is 50,000,000 base units. The server needs no Solana package. The client needs
`@solana/kit` and `@solana-program/token` as well:

```sh
npm install @bcptechnologies/tgbp-kit viem @x402/core @x402/evm @solana/kit @solana-program/token  # client
```

```ts
import { TGBP_SOLANA_DEVNET, tgbpPaymentMiddleware } from '@bcptechnologies/tgbp-kit/x402/server'

app.use(
  tgbpPaymentMiddleware({
    routes: { 'GET /quote': { pence: 5, payTo: 'YourSolanaWallet', description: 'A quote' } },
    token: TGBP_SOLANA_DEVNET,
  }),
)
```

```ts
import { createSolanaRpc } from '@solana/kit'
import { createTgbpSolanaPaymentFetch } from '@bcptechnologies/tgbp-kit/x402/client'

const pay = createTgbpSolanaPaymentFetch({
  rpc: createSolanaRpc('https://api.devnet.solana.com'),
  signer, // a TransactionSigner from @solana/kit
  maxPencePerRequest: 10,
  guard, // its policy allows "x402" on "solana-devnet"
})
const { settlement } = await pay('https://api.example.com/quote', undefined, {
  reason: 'a quote the user asked for',
})
console.log(settlement?.transaction) // the Solana devnet transaction signature
```

The Solana client follows the same rules as the Base one: the spend policy, the limits, the
ledger entry, the redirect checks, [payee screening](#payee-screening) and the errors. On
mainnet, pass `api` to screen the payee: the offer's `payTo` wallet, on the API's `solana`
chain, its base58 compared exactly. A devnet payee is recorded as `skipped`. What differs:

- **The payment is one token transfer.** The client signs a transaction of exactly three
  instructions: a compute unit limit, a compute unit price, and one tGBP `transferChecked`. It
  adds no Memo, unlike x402's own Solana client. A wallet policy that reads a single SPL
  transfer can then check the amount and the payee. A random compute unit limit between 20,000
  and 85,535 keeps two equal payments on one blockhash apart, as the memo would, so a facilitator
  that caps compute units must allow 85,535.
- **The payer needs no SOL.** The facilitator's fee payer, named in the offer's `extra.feePayer`,
  pays the fee and signs last. The client refuses an offer that names the payer as fee payer, or
  that asks for a memo.
- **The payee needs a tGBP token account.** The facilitator does not create one, so the client
  throws `PAYMENT_NOT_OFFERED` before signing when the payee has none. It also throws
  `ADDRESS_BANNED` when either token account is frozen, and `INSUFFICIENT_BALANCE`.
- **A payment expires with its blockhash.** The client takes the blockhash from its own RPC,
  never from the server's terms. A signed payment can land until `error.details.lastValidBlockHeight`,
  about a minute after signing, so check the payer's balance or wait until the `confirmed` block
  height passes it before you retry a `PAYMENT_REFUSED` or `PAYMENT_UNCONFIRMED` payment. A
  pending settlement is resent as on Base, until the blockhash expires rather than a deadline, and
  `error.details.transaction` is then the transaction signature the seller reported. A receipt
  for such a payment records `last_valid_block_height` in place of `deadline`.

The middleware identifies a Solana payment by its transaction message, as the chain does, so each
one settles at most once, however it is signed or its base64 is spelt. It refuses a payload whose
transaction does not parse that way, without asking the facilitator. To verify payments with your
own copy of x402's Solana facilitator, check that it runs on the `@solana/kit` major it was built
for: version 2.28.0 refuses every payer signature on `@solana/kit` 8. `quoteTgbpPayment(url, undefined, { token:
TGBP_SOLANA_DEVNET })` reads a Solana route's price.

`pnpm x402:solana-demo --pay-to <wallet>` runs the whole flow on Solana devnet: a fresh payer
holding no SOL pays the example seller 5p, and the demo checks the transaction on chain. The
payee must already hold a tGBP token account; the demo prints the `spl-token transfer` line that
funds the payer.

### MPP streaming sessions on Solana devnet

`@bcptechnologies/tgbp-kit/mpp/solana` pays a metered resource unit by unit inside one MPP
`session`, on Solana devnet. `openTgbpSolanaSession` escrows a deposit in a payment channel once;
each `next()` then pays one unit with an off-chain voucher, a signed running total, and `close()`
settles the last voucher and returns the rest of the deposit. The open and the close are the only
two on-chain transactions, and the seller, as the channel's operator, pays both fees (in
`@solana/mpp` 0.7.0 the open names the operator fee payer and rent payer, and the seller sends the
close), so the payer needs test tGBP but no SOL.
It needs `@solana/kit`, `@solana/mpp` and `mppx`, and loads them when a session opens.

```ts
import { openTgbpSolanaSession } from '@bcptechnologies/tgbp-kit/mpp/solana'

const session = await openTgbpSolanaSession({
  url: 'https://api.example.com/stream',
  signer, // a TransactionSigner from @solana/kit that holds the deposit in tGBP
  guard, // its policy allows "x402" on "solana-devnet", the seller, and the URL as a service
  depositPence: 200, // the most the session may spend, escrowed on open
  reason: 'a metered data stream',
})
const response = await session.next() // pays one unit, at the price the seller's challenge sets
const { signature, spent, refunded } = await session.close()
```

The spend guard authorizes the whole deposit once, before anything is signed, as one x402
payment that names the session; the ledger keeps counting all of it, and `close()` adds a record
of what the session spent that counts nothing. `next()` throws `PAYMENT_OVER_LIMIT`, and signs
nothing, once another unit would pass the deposit. The kit opens a channel only on the
payment-channels program `CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX`, with no split to another
recipient, because the payer signs the open. The example seller sells `GET /stream` this
way; `pnpm x402:solana-session` runs a whole session on devnet and checks it on chain. The
[sessions page](https://dev.tokenisedgbp.com/sessions) has the details.

## Facilitator

`facilitator/` is a Cloudflare Worker that verifies and settles tGBP x402 payments on Base, in the
`exact`, `upto` and `batch-settlement` schemes. See its [README](facilitator/README.md).

## Test tGBP faucet (Base Sepolia)

The faucet sends 10 test tGBP on Base Sepolia, once every 24 hours per address and per network
(an IPv4 address, or an IPv6 /64). It funds no other chain, and stops for the day after 200 drips.

```sh
npx -p @bcptechnologies/tgbp-kit tgbp-faucet 0xYourAddress
```

```ts
import { requestTestTgbp } from '@bcptechnologies/tgbp-kit/faucet'

const { hash, explorerUrl } = await requestTestTgbp({ address: '0xYourAddress' })
```

A refusal throws `FAUCET_REFUSED`. `details.reason` is `rate_limited`, `daily_limit`,
`wrong_chain`, `invalid_request` or `unavailable`, and a rate limit carries
`details.retryAfterSeconds`. A drip with `confirmed: false` was broadcast but its receipt was
late: check `explorerUrl` before you ask again. The
[quickstart](https://dev.tokenisedgbp.com/quickstart#fund) has the same faucet as a form.

## Errors

Failures the kit can explain throw a `TgbpKitError` with a `code`:

| Code | Meaning |
|---|---|
| `TOKEN_PAUSED` | The token contract is paused on this chain (EVM). |
| `ADDRESS_BANNED` | The sender or recipient is banned (EVM), or their token account is frozen (Solana). |
| `WRONG_CHAIN_ADDRESS` | The address is not valid on this chain, or the client is on a different chain. |
| `INSUFFICIENT_BALANCE` | The sender holds less tGBP than the amount. |
| `UNKNOWN_CHAIN` | tGBP is not deployed on the requested chain. |
| `TRANSFER_UNCONFIRMED` | A transfer was broadcast but its confirmation failed or timed out. Check `details.hash` (EVM) or `details.signature` (Solana) on chain before you retry: a retry may pay twice. |
| `TRANSFER_REVERTED` | The EVM transaction was mined but reverted. `details.hash` names it. |
| `WATCHER_STOPPED` | A watcher's stream ended or failed. Restart it to keep receiving transfers. |
| `API_ERROR` | The API answered with an error. `details` has `status`, `apiCode` and `requestId`. |
| `API_UNREACHABLE` | The API gave no response after every retry. |
| `SPEND_POLICY_DENIED` | The agent spend policy refused the action. `details.rule` names the rule. |
| `AGENT_REVOKED` | The tGBP API says the agent's credential is revoked, expired or unknown. `details.credentialId` and `details.status` say which. Nothing was signed. |
| `PAYMENT_NOT_OFFERED` | An x402 server asked for payment but offered no tGBP payment on the client's chain, or answered with a redirect the client does not follow: to a location that is not a URL, more than 20 times, in a browser, or to an MCP estimate. |
| `PAYMENT_OVER_LIMIT` | An x402 price is above the client's `maxPencePerRequest`. |
| `PAYMENT_REFUSED` | The x402 server rejected a signed payment; `details.reason` says why. |
| `PAYMENT_UNCONFIRMED` | The client signed an x402 payment, but no matching settlement came back. |
| `PAYMENT_ALREADY_SETTLED` | The x402 seller reports the payment already settled, but this call got no response for it. |
| `SWAP_NOT_READY` | The swap of tGBP to USDC for a USDC-priced seller had not converted when the seller's payment window closed, or ended without converting, so nothing was paid. `details` has `swapIntentId`, `depositTransaction` and `status`. |
| `SWAP_FAILED` | The swap API's quote, deposit session or swap intent for a USDC-priced seller was unusable. No tGBP was deposited and nothing was paid. |
| `PAYEE_HIGH_RISK` | The tGBP API screened the x402 payee at or above the policy's `x402.payeeRiskThreshold`. Nothing was signed. |
| `PAYEE_UNSCREENED` | The x402 payee could not be screened, and the policy does not set `x402.allowUnscreenedPayee`. Nothing was signed. |
| `FAUCET_REFUSED` | The test tGBP faucet sent nothing. `details.reason` says why. |

After a 5xx or `API_UNREACHABLE`, a create may have taken effect. Retry it only with
`error.details.idempotencyKey`, or read the record before you send anything new.

A 409 `duplicate_request` on a create means an earlier request with this key is still in progress.
Retry with the same key, never a new one. Any other 409 created nothing.

```ts
import { isTgbpKitError } from '@bcptechnologies/tgbp-kit'

try {
  await transfer(params)
} catch (error) {
  if (isTgbpKitError(error, 'INSUFFICIENT_BALANCE')) showTopUp(error.details)
  else throw error
}
```

The kit maps on-chain reverts (`EnforcedPause`, `AccountBanned`, `ERC20InsufficientBalance`) and
Solana token-program errors to the same codes.

## Development

```sh
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test
```

The EVM tests start a local [anvil](https://getfoundry.sh) chain and run against `MockTgbp`, a test
double with tGBP's decimals, pause, ban list and custom errors. The Solana tests use an in-memory
RPC. `pnpm build:fixtures` recompiles the mock contract (it needs `forge`).

### Public text

This repo is public. Commit messages, pull request titles and bodies, and branch names carry no
internal issue keys. The `Public text` workflow fails a pull request that names one.

### Generated files

`src/registry/tokens.generated.ts`, `src/api/*.generated.ts` and `python/spec/*.json` are
generated from private tGBP sources, so only the tGBP team can regenerate them. CI checks on `main` and daily that they still
match their sources. It also checks that no signing, custody or banking provider name appears in
this repo or in the published build.

### Sandbox test

`test/sandbox.integration.test.ts` mints test tGBP on the sandbox and then creates and cancels a
redemption. It runs when `TGBP_SANDBOX_API_KEY` is set, with `TGBP_SANDBOX_CUSTOMER_ID`,
`TGBP_SANDBOX_ADDRESS` and `TGBP_SANDBOX_BANK_ID` naming records that key's account owns.
CI's `sandbox` job runs it on `main` and daily, with all four set as secrets in the `sandbox`
environment.

## Developer site

`site/` is <https://dev.tokenisedgbp.com>: static pages served by a Cloudflare Worker. Its script
runs only for `/api/*`, which is the test tGBP faucet (`site/worker/`). A Durable Object runs one
drip at a time and keeps the rate limits. The faucet wallet's key is a Worker secret,
`FAUCET_PRIVATE_KEY`, and `FAUCET_RPC_URL` overrides Base's public RPC. The wallet is a fresh key
with no role on the token, and holds only test tGBP and a little Base Sepolia ETH for gas. The quickstart pages embed the scripts in `examples/quickstart/` and
`examples/python-quickstart/` verbatim, and
`test/site.test.ts` fails when they drift apart or when a page is missing from `llms.txt`.

For AI agents, every page has a Markdown copy at its path plus `.md` (`/index.md` for the home
page), and `llms.txt` links those copies. Each page also opens with a short note for AI readers.
`pnpm generate:site-md` writes the copies from the HTML. The test fails when a copy is out of date.
Add an entry to `releases.html` with each npm or PyPI release.

```sh
pnpm generate:site-md                         # rewrite the Markdown copies after editing a page
pnpm dlx wrangler@4.119.0 dev --cwd site      # serve locally
pnpm dlx wrangler@4.119.0 deploy --cwd site   # publish; needs Cloudflare access
pnpm dlx wrangler@4.119.0 secret put FAUCET_PRIVATE_KEY --cwd site   # the faucet wallet's key
```

## Support

Email [support@tgbp.io](mailto:support@tgbp.io), or ask in the [tGBP developers Telegram group](https://t.me/tgbpdevs).

## Security

Report vulnerabilities as described at <https://tokenisedgbp.com/.well-known/security.txt>.

## Licence

[MIT](LICENSE)
