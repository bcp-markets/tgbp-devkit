# Signed payment receipts

> **For AI agents.** This page is also Markdown, at [/receipts.md](https://dev.tokenisedgbp.com/receipts.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

The kit writes a signed receipt for every x402 payment its spend guard decides. A receipt says which agent paid, under what authority, whom, how much, and how it ended. Each line is signed and carries the hash of the line before it, so you can prove a receipt ledger is the one the kit wrote.

## Where receipts go

The `tgbp_x402_pay` tool writes receipts to `<ledger file>.receipts.jsonl`, beside the spend ledger. It signs them with an Ed25519 key made on the first payment. The `tgbp-mcp` server keeps the key beside the spend policy, in `<policy file>.receipt-key.pem`; a server you build with `createTgbpMcpServer` keeps it beside the ledger unless you pass `receiptKeyPath`. Anyone who can read the key file can sign receipts, so keep it as private as the wallet key. A receipt ledger proves what the kit wrote to someone who trusts the machine that holds the key.

The x402 client writes receipts when you pass it a ledger:

```
import { ReceiptLedger } from '@bcptechnologies/tgbp-kit/agent'
import { createTgbpPaymentFetch } from '@bcptechnologies/tgbp-kit/x402/client'

const receipts = new ReceiptLedger({
  path: 'spend-policy.ledger.jsonl.receipts.jsonl',
  keyPath: 'spend-policy.json.receipt-key.pem',
})
const pay = createTgbpPaymentFetch({ publicClient, walletClient, maxPencePerRequest: 10, guard, receipts })
// guard, publicClient and walletClient as in the README's x402 example
const { receipt } = await pay('https://api.example.com/quote', undefined, { reason: 'a quote' })
console.log(receipt) // { id, sig, outcomeSig }, or { id, sig, outcomeError }; undefined if nothing was paid
```

## Two records per payment

The receipt is written when the guard decides, before anything is signed. A refused payment ends there, with `outcome: "refused"` and the rule that refused it. An allowed payment gets `outcome: "authorized"`, and a second record follows once the paid request returns. That outcome record names the receipt it closes in `receipt`, and says `settled` with the transaction hash the server reported, `failed` with the error code, or `unconfirmed` when the payment was sent and the kit could not tell whether it settled. Before the guard decides, the kit checks that it holds the ledger's key and can open the ledger to append, and it signs nothing without a receipt. A write that still fails after the guard decided leaves the payment counted against the caps, unsigned.

A `failed` or `unconfirmed` payment that was signed carries its `deadline`, or on Solana its `last_valid_block_height`, and may still settle until then. The spend guard counts every allowed payment against its caps whatever the outcome, so the spend ledger may overstate the day's spend but never understate it.

`tgbp_x402_pay` returns `receipt.id` and `receipt.sig` with a paid response. A refusal or a kit error carries them in `details.receipt`; a cancel or a time limit throws without them. Only the guard's decision writes a receipt: a URL that asks for no payment, a price over the limit, an offer the kit cannot pay, or a cancel before the guard decides writes none.

## Verify a receipt ledger

`verifyLedger` checks each line's signature against your public key, its `prev_hash` against the line before, and that each outcome closes one earlier allowed receipt. An edited, deleted or reordered line fails, and the result names the line.

```
import { ReceiptLedger, verifyLedger } from '@bcptechnologies/tgbp-kit/agent'

const publicKey = await receipts.publicKey() // share this, never the key file
const result = await verifyLedger('spend-policy.ledger.jsonl.receipts.jsonl', publicKey)
// { ok: true, records: 5, head: '…', rerun: 2, notRerun: 0 } or { ok: false, line: 3, problem: '…' }
```

Lines removed from the end leave a shorter chain that still verifies. Keep the `head` from an earlier check, or a receipt id and signature the tool returned, to catch that.

A missing file verifies as empty, so compare `records` and `head` with values you kept. The kit refuses to add to a receipt ledger with a line it cannot read or a line signed by another key, and refuses to make a new key for a ledger that already holds records. Either way every payment is refused with `rule: "receipts"`. To go on, move the ledger aside, keep it as evidence, and let the kit start a new one.

## Re-run every decision

The ledger stores each spend policy once, in a signed `rules` record before the first receipt decided under it. The record's `policy_hash` is the policy's SHA-256, and serves as its version: each receipt names it in `authority.policy_hash`. Each receipt's `inputs` record what the guard decided from beyond the policy and the request.

`verifyLedger` checks that each stored policy hashes to its version. Then it re-runs every decision, refused or allowed, on its inputs under the policy it names: the payee screen first, then each of the guard's checks in the guard's order. It names the first receipt whose recorded outcome or rule differs, and counts the decisions it re-ran in `rerun`; `records` counts every line, rule sets and outcomes included. It also checks that each receipt's `inputs.amount` is its `payment_amount`. It reads only the ledger file and the public key, with no network. The same check runs from a shell, and exits 1 naming the line:

```
openssl pkey -in spend-policy.json.receipt-key.pem -pubout -out receipt-key.pub.pem
npx -p @bcptechnologies/tgbp-kit tgbp-receipts verify spend-policy.ledger.jsonl.receipts.jsonl receipt-key.pub.pem
```

A re-run takes the recorded inputs as given: it proves each decision follows from its policy and inputs, not that the inputs are true. A receipt written by version 1 of the format names no stored policy, and one decided by a guard of your own records no inputs. Neither can be re-run, so `notRerun` counts them.

## The fields, and Mastercard Verifiable Intent

Field names follow [Mastercard Verifiable Intent](https://verifiableintent.dev/) where it defines one, as of its [draft v0.1 of 18 February 2026](https://verifiableintent.dev/spec/credential-format/). Verifiable Intent records a user's intent and an agent's action as linked SD-JWTs. It defines no outcome, receipt or payment rail.

| Receipt field | What it holds | Verifiable Intent counterpart |
| --- | --- | --- |
| `id` | The receipt's id, a UUID. | None. |
| `iat` | When the record was written, in seconds since the epoch. | `iat`, on every layer. |
| `agent` | The paying wallet as a CAIP-10 account, such as `eip155:84532:0x…`. | None. The closest is the agent key in the intent layer's `cnf.jwk`. |
| `authority.policy_hash` | The SHA-256 of the spend policy, its keys sorted. | None. The closest is the intent layer's `constraints`. |
| `authority.rule` | The rule that refused the payment, or, for an allowed one: `firstPayment` when the owner approved the first payment to its service, `mandate` when a mandate that names the payee approved it, or `services` for a service paid before. `unknown` when a custom guard does not say. | None. The closest are the constraint types, such as `mandate.payment.budget`. |
| `authority.mandate` | The [AP2 mandate](https://dev.tokenisedgbp.com/mandates.md) the payment was made under: its `id`, `type`, `stage` and `hash`. Null without one. | The intent layer's mandate objects. |
| `payee.id` | The payee address. | `payee.id`. |
| `asset` | The tGBP contract address. | None. `payment_amount.currency` names the currency only. |
| `network` | The CAIP-2 network, such as `eip155:84532`. | None. The closest is `payment_instrument.type`. |
| `payment_amount.amount` | The price in pence, as a decimal string, since an x402 price can be a fraction of a penny. | `payment_amount.amount`, in minor units, as an integer. |
| `payment_amount.currency` | Always `GBP`. | `payment_amount.currency`. |
| `url` | The URL paid for, without credentials, query or fragment. | None. The closest are `payee.website` and `line_items`. |
| `reason` | Why the agent said it was paying. | None. The closest is `prompt_summary`. |
| `inputs` | What the spend guard decided from, so the decision can be re-run: the `chain`, the `amount` in pounds, when it last checked the expiry (`checked_at`), what the spend ledger held (`spent_today`, `category_spent`, `payments_last_minute`, `paid_service_before`), whether a mandate the person signed named the payee (`payee_named`) and which (`payee_named_by`), the owner's answer (`approved`), the credential's status (`credential`), a mandate's refusal (`mandate_refusal`) and a ledger failure (`ledger_error`). A field is absent when the guard decided before reading it. | None. |
| `screening` | The tGBP API's screen of the payee before the decision: its `verdict` (`low`, `medium`, `high` or `ofac`) with the risk score, direct hit, sanctions designations and screen time; `skipped` with `reason: "testnet"`; or `unavailable` with the error and whether the policy `allowed` the payment. A payment refused for its payee names `payeeRiskThreshold` or `allowUnscreenedPayee` in `authority.rule`. | None. |
| `outcome` | `refused` or `authorized` on the receipt, and `settled`, `failed` or `unconfirmed` on its outcome record. | None. |
| `transaction_id` | On a settled outcome, the transaction hash, as the server reported it. | `transaction_id`. |
| `error` | On a failed or unconfirmed outcome, the error code, or `CANCELLED`. | None. |
| `deadline` | On a failed or unconfirmed outcome of a signed payment, when the signature stops being valid, in seconds since the epoch. | None. The closest is `exp`. |
| `last_valid_block_height` | On a failed or unconfirmed outcome of a signed Solana payment, the last block height its transaction can land in, as a decimal string. | None. |
| `receipt` | On an outcome record, the id of the receipt it closes. | None. |
| `kid` | The SHA-256 of the signing key's public key. | The `kid` header. |
| `prev_hash` | The SHA-256 of the line before, or null on the first line. | None. `sd_hash` links each layer to the one before in the same way. |
| `sig` | The Ed25519 signature over the record without `sig`. | The JWT signature. |

Hashes and signatures are base64url, as Verifiable Intent writes them. Until each agent has a key of its own, one kit key signs every receipt.
