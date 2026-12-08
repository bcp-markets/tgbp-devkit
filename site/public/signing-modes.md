# Signing modes

> **For AI agents.** This page is also Markdown, at [/signing-modes.md](https://dev.tokenisedgbp.com/signing-modes.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

An agent's spend policy names who signs its payments, in `mode`. The kit's spend guard runs on the agent's machine in every mode. The modes differ in what still holds when someone gets around the guard or steals the key.

|  | `local` | `custodial` | `session-key` |
| --- | --- | --- | --- |
| Who holds the key | The agent's machine | A custody service; the agent holds credentials that ask it to sign | The agent holds a session key; the owner keeps the account key |
| Who enforces the limits | The spend guard alone, on the agent's machine | The spend guard, then the custody service's signing policy | The spend guard, then the chain, through the session permission's caveats |
| What a stolen key can do | Spend everything the wallet holds | Stolen credentials get only what the service's policy signs | Pay listed payees only, up to the cap per period, until the expiry or the owner revokes it |
| Status | Available | Bring your own: pass the custody service's signer as the wallet client | Testnet pilot on Base Sepolia |

## Session keys

A session key is self-custody with limits the chain enforces. It uses two Draft standards: ERC-7715, which requests the permission, and ERC-7710, which redeems it. The kit builds them on the MetaMask Delegation Framework v1.3.0 contracts deployed on Base Sepolia.

1. The owner's account becomes a smart account by EIP-7702, in one transaction. `upgradeToSmartAccount` sends it. The address and the tGBP stay where they are.
2. The owner grants the agent's key a session permission: tGBP only, an amount per period, a list of payees and an expiry. `sessionPermissionRequest` builds the ERC-7715 request and `grantSessionPermission` signs it. Granting costs no gas.
3. The agent pays x402 sellers that offer the `erc7710` method. Pass the permission to `createTgbpPaymentFetch` as `sessionPermission`, under a policy with `"mode": "session-key"`. For each payment, the agent signs a delegation for one exact transfer, which anyone can redeem once. The facilitator then redeems it, and the owner's account sends the tGBP.
4. The owner revokes the permission with `revokeSessionPermission`, in one transaction. Every later payment under it reverts.

A seller offers the method with `sessionKeys: true` in `tgbpPaymentMiddleware`, through a facilitator that supports it. The kit's facilitator does: it redeems only through the Delegation Framework's manager and its own caveat enforcers, and it simulates each payment before it settles it. The [session-key pilot](https://github.com/bcp-markets/tgbp-devkit/tree/main/examples/session-keys) runs the whole flow on Base Sepolia and logs each transaction.

ERC-7715 and ERC-7710 are Drafts, so session keys stay on testnet. The pilot has no paymaster, so the owner pays the gas for the upgrade and the revoke.
