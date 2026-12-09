# Pay under an AP2 mandate

> **For AI agents.** This page is also Markdown, at [/mandates.md](https://dev.tokenisedgbp.com/mandates.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

A spend policy says what an agent may do. A mandate says what a person asked for. [AP2](https://ap2-protocol.org/), the Agent Payments Protocol, is the open standard for that: the person signs a mandate, and the agent pays only within it. The kit verifies AP2 v0.2 mandates and checks every x402 payment against them as well as against its spend policy. Either can refuse, so the stricter one wins. The kit never makes or signs a mandate.

AP2 v0.2 has two mandates. A Checkout Mandate says what to buy, and a Payment Mandate says how much, to whom and when. Each is open, the person's limits signed in advance, or closed, one exact payment. A mandate is an SD-JWT. A closed mandate the agent signed under an open one arrives as a chain of SD-JWTs joined by `~~`.

## Trust the person's key

Add the public key the person signs mandates with to the spend policy, as an EC P-256 JWK in `mandates.keys`. A mandate must verify under one of these keys. A policy with no `mandates` refuses every payment that comes with one. The policy refuses a key that carries its private part, `d`.

```
{
  "version": 1,
  "expiresAt": "2027-01-01T00:00:00Z",
  "actions": ["x402"],
  "chains": ["base-sepolia"],
  "destinations": ["0x1111111111111111111111111111111111111111"],
  "perTransferCap": "1.00",
  "dailyCap": "5.00",
  "redemptionApprovalAbove": "0",
  "x402": {
    "services": [{ "match": "api.example.com", "category": "quotes" }],
    "categoryBudgets": { "quotes": "5.00" },
    "paymentsPerMinute": 10
  },
  "mandates": {
    "keys": [{ "kty": "EC", "crv": "P-256", "x": "<x>", "y": "<y>", "kid": "user-key-1" }]
  }
}
```

## Pass a mandate

Pass the mandate as the person sent it, next to the payment's `reason`. A Payment Mandate that references a Checkout Mandate needs that Checkout Mandate too: pass both, as a list.

```
import { readFile } from 'node:fs/promises'
import { createSpendGuard, loadSpendPolicy, ReceiptLedger } from '@bcptechnologies/tgbp-kit/agent'
import { createTgbpPaymentFetch } from '@bcptechnologies/tgbp-kit/x402/client'

const guard = createSpendGuard({
  policy: await loadSpendPolicy('policy.json'),
  ledgerPath: 'policy.ledger.jsonl',
})
const fetchPaid = createTgbpPaymentFetch({
  publicClient,
  walletClient,
  maxPencePerRequest: 10,
  guard,
  receipts: new ReceiptLedger({ path: 'receipts.jsonl', keyPath: 'receipt-key.pem' }),
})

const paid = await fetchPaid('https://api.example.com/quote', undefined, {
  reason: 'the price quote the user asked for',
  mandate: (await readFile('mandate.txt', 'utf8')).trim(),
})
console.log(paid.receipt)
```

Through the MCP server, give `tgbp_x402_pay` the same mandate as its `mandate` argument, a string or a list of two strings:

```
{
  "url": "https://api.example.com/quote",
  "maxPence": 5,
  "reason": "the price quote the user asked for",
  "mandate": "eyJhbGciOiJFUzI1NiJ9…~WyJzYWx0Iiwi…~"
}
```

Without a mandate, a payment works as before: the spend policy alone decides.

## One approval for a whole task

To let an agent finish a task without asking the person at every payment, the person signs one open Payment Mandate for the task. AP2 v0.1 called this an Intent Mandate. v0.2 has no such type: it [defines two mandates](https://ap2-protocol.org/ap2/specification/), and their open forms do the same job. Give the mandate these [constraints](https://ap2-protocol.org/ap2/payment_mandate/):

- `payment.allowed_payees`: whom the agent may pay.
- `payment.budget`: the most the task may spend, in pounds, across all its payments.
- `payment.agent_recurrence`: lets the agent use the mandate more than once. `ON_DEMAND` sets no interval.
- `exp`, and `payment.execution_date` if you need one: when the task must be done.

```
{
  "vct": "mandate.payment.open.1",
  "constraints": [
    { "type": "payment.amount_range", "currency": "GBP", "max": 5 },
    { "type": "payment.allowed_payees", "allowed": [{ "id": "0x1111111111111111111111111111111111111111", "name": "Quote API" }] },
    { "type": "payment.reference", "conditional_transaction_id": "<hash of the open Checkout Mandate>" },
    { "type": "payment.agent_recurrence", "frequency": "ON_DEMAND" },
    { "type": "payment.budget", "currency": "GBP", "max": 0.15 }
  ],
  "cnf": { "jwk": "<the agent's public key>" },
  "exp": 1765300000
}
```

The guard counts every payment it allowed under the mandate from the spend ledger, so an agent restarted on the same ledger cannot spend the budget again. A payment it allowed still counts if it then fails to settle. A payment past the budget, to another payee or after `exp` is refused before it is signed, and `details.constraint` names the limit: `payment.budget`, `payment.allowed_payees` or `exp`. The spend policy still applies inside the mandate, with one change. A mandate that names the payee and carries an `exp` approves the first payment to a new service, so the guard asks nobody. It names the payee in `payment.allowed_payees`, `checkout.allowed_merchants` or an open Payment Mandate's `payee`, or as a closed mandate's payee or merchant. Only the first SD-JWT in a chain counts, the one the person signed under a key the policy trusts. The agent signs every later one, so a payee named only there still needs the owner's approval, as does a mandate that names no payee or never expires. The receipt names `rule: 'mandate'` for a first payment the mandate approved, and `firstPayment` for one the owner approved. [`examples/intent-mandate`](https://github.com/bcp-markets/tgbp-devkit/tree/main/examples/intent-mandate) runs a 15p task on Base Sepolia: three 5p payments pass, and the fourth is refused.

## What the kit checks

First the mandate itself: the ES256 signature of every SD-JWT in its chain, each later one under the key the one before it names, the AP2 v0.2 schema, `iat` and `exp`. The agent may withhold no disclosure, so a mandate's SD-JWTs carry no decoy digests: a constraint or an `exp` it hid would be one it escaped. Then the payment. A merchant's `id` must be the payee address, and amounts are in GBP: in pence, except `payment.budget`'s `max`, which AP2 gives in pounds.

| Mandate | A payment passes only when | How often |
| --- | --- | --- |
| Closed Payment Mandate | The payee is `payee.id` and the price is `payment_amount`, exactly. A future `execution_date` is not due yet. It names no `pisp`. | Once. Its `transaction_id` pays one payment, and so does the closed Checkout Mandate whose `checkout_hash` it is. |
| Open Payment Mandate | The price is inside `payment.amount_range`, which it must have. The payee is in `payment.allowed_payees`, and now is inside `payment.execution_date`, when it has them. The Checkout Mandate its `payment.reference` names comes with it. | Once, or as `payment.agent_recurrence` and `payment.budget` allow. A recurrence needs a budget. |
| Closed Checkout Mandate | The checkout's merchant is the payee, and its total is the price. | Once. Its `checkout_hash` pays one payment. |
| Open Checkout Mandate | The payee is in `checkout.allowed_merchants`. | As often as the Payment Mandate that comes with it allows. |

A closed mandate the agent signed under an open one must also pass the open one. A Checkout Mandate sets no amount on its own, unless it is a closed one the person signed, so any other must come with a Payment Mandate. The spend ledger records every mandate a payment used, so a mandate's one use and its budget hold across restarts. A payment stays recorded if it then fails, so a closed mandate whose payment failed cannot pay again. The kit checks `exp` again just before it records the payment, after any wait for approval. A mandate with no `exp` does not expire.

## What a refusal says

A payment a mandate does not allow throws `SPEND_POLICY_DENIED` with `details.rule` set to `mandate` and nothing signed. `details.constraint` names what refused: an AP2 constraint such as `payment.amount_range`, a claim such as `payee`, `closed` for a closed mandate that has already paid, or `signature`. A payment inside the mandate but outside the spend policy is refused by the policy's rule, such as `perTransferCap`. Once a mandate verifies, every refusal names it in `details.mandate`. The mandate's text never goes into an error.

## What the receipt records

The [signed receipt](https://dev.tokenisedgbp.com/receipts.md) names the mandate in `authority.mandate`. With a Payment Mandate and a Checkout Mandate, it names the Payment Mandate.

| Field | What it holds |
| --- | --- |
| `id` | A closed mandate's `transaction_id` or `checkout_hash`. AP2 gives an open mandate no id, so it is the base64url SHA-256 of its signed header and payload: no reordering of its disclosures changes it, so its uses all count. |
| `type` | `payment` or `checkout`. |
| `stage` | `open` or `closed`. |
| `hash` | The base64url SHA-256 of the last SD-JWT in the chain, as presented, the way AP2 computes `sd_hash`. |

## What the kit does not check

- Line items. In AP2 the merchant checks them against its cart, and an x402 payment has no cart.
- The merchant's signature on a closed Checkout Mandate's `checkout_jwt`. The person's mandate signature covers it.
- A key-binding JWT's audience and nonce. The kit refuses a mandate that ends with one. It runs beside the wallet that pays, so whoever holds a mandate the person signed directly can pay under it there: keep a mandate as private as the wallet key.
- Payment instruments and payment initiation providers. A tGBP payment over x402 has neither, so an open mandate that limits them, or a closed one that names a `pisp`, is refused. A closed mandate's `payment_instrument` is not matched: the kit pays from its own wallet.
