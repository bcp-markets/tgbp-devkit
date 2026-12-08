# Revoke an agent

> **For AI agents.** This page is also Markdown, at [/revoke-an-agent.md](https://dev.tokenisedgbp.com/revoke-an-agent.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

Each agent of a verified tGBP client can carry a credential that tGBP signs. It names the client behind the agent and the wallets the agent pays from. The client can revoke it at any time, and from then the agent's payments fail within seconds.

## Revoke an agent

Call the tGBP API with the client's API key and the agent's id, the `id` that registering the agent returned:

```
curl -X POST https://sandbox.tgbp.io/api/v1/agents/<agent id>/revoke \
  -H "X-API-Key: $TGBP_API_KEY" -H "content-type: application/json" \
  -d '{"reason": "lost trust"}'
```

The answer shows the agent with `status` set to `revoked`. A revocation is final. Revoking an agent that is already revoked or expired answers 409. Only the client that registered an agent can revoke it.

## What the agent sees

| Where | When | What the agent gets |
| --- | --- | --- |
| The kit's spend guard | Within 15 seconds of the revoke | A `TgbpKitError` with code `AGENT_REVOKED`, thrown before anything is signed. `details.credentialId` names the credential and `details.status` says `revoked`, `expired` or `unknown`. |
| The tGBP x402 facilitator | Within 15 seconds of the revoke, for a payment that carries the credential | The payment fails verification with `agent_credential_revoked`, and nothing settles. A seller that answers 402 again makes the kit throw `PAYMENT_REFUSED`. |

Pass the credential to the spend guard as `agentCredential`. Before each action that moves value, the guard asks the tGBP API for the credential's status, and reuses an answer for at most 10 seconds. A request takes up to 5 seconds more, so a revocation reaches the guard within 15. The guard trusts the credential it is given: it checks the expiry and asks the issuer the credential names, and does not verify the signature. The spend ledger records each refusal as an `agent-revoked` record, and the receipt ledger, when the agent keeps one, records a refused receipt.

When the guard cannot reach the API, it refuses with `SPEND_POLICY_DENIED` and `details.rule` set to `agentCredential`. A policy that sets `allowUnreachableCredentialStatus` lets such a payment go ahead, and the spend ledger marks it `unreachable`. An answer the kit cannot read refuses either way.

The facilitator reads the credential from the payment's `tgbpAgentCredential` extension, as `{"credential": "<the credential>"}`. The kit's x402 client does not add it yet, so a payment the kit makes reaches the facilitator uncredentialed, and the spend guard is what stops it. It refuses a credential that is revoked or expired, whose signature does not verify against the tGBP keys, or that does not name the payer's address. It reads the revocation list again once it is 10 seconds old. When it cannot read the list or the keys, it refuses with `agent_credential_unverifiable`.

## What a revocation does not stop

- **A payment with no credential.** The facilitator still settles it, and logs it as `uncredentialed`, until credentialed agents are the norm.
- **Other routes.** The agent's wallet key still signs. A transfer it sends straight to the chain, or a payment through another facilitator, does not pass either check. Under a session key, revoke the session permission too, so the chain refuses as well.

The [revocation timing run](https://github.com/bcp-markets/tgbp-devkit/tree/main/examples/agent-revocation) registers an agent on the sandbox, revokes it, and logs when each check first refuses its payments.
