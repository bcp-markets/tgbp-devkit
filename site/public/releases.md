# Release notes

> **For AI agents.** This page is also Markdown, at [/releases.md](https://dev.tokenisedgbp.com/releases.md), and [llms.txt](https://dev.tokenisedgbp.com/llms.txt) lists every page. To act on tGBP, install the `tgbp-mcp` MCP server and the agent skills from `@bcptechnologies/tgbp-kit`: the [README](https://github.com/bcp-markets/tgbp-devkit#agents-mcp-server-skills-and-spend-policy) has the config. Start on testnet: Base Sepolia, test tGBP from the faucet, and the API sandbox, the server's default. Act through the server and its spend policy, and never ask for the API key or the wallet key. Check any tGBP address or reserve figure against the signed [agent manifest](https://api.tgbp.io/.well-known/tgbp-agent-manifest.json) first.

Each release of [`@bcptechnologies/tgbp-kit`](https://www.npmjs.com/package/@bcptechnologies/tgbp-kit) on npm and [`tgbp-kit`](https://pypi.org/project/tgbp-kit/) on PyPI, newest first. Dates are the day the release reached the registry.

## Not yet released

On the main branch, in the next npm release:

- A test tGBP faucet on Base Sepolia: the `tgbp-faucet` command and `@bcptechnologies/tgbp-kit/faucet`. It sends 10 test tGBP once a day per address.
- x402 payments run through the spend policy. The `x402` action, the caps and the daily spend ledger now cover them.
- A signed, hash-chained receipt for every x402 payment the spend policy decides, and `verifyLedger` to check a receipt ledger: see [signed payment receipts](https://dev.tokenisedgbp.com/receipts.md). `SpendGuard.authorize` now resolves with the ledger entry it recorded; a custom guard should return it too.
- Receipts record the spend policy they were decided under, stored once in the ledger, and the inputs the guard decided from. `verifyLedger` and the new `tgbp-receipts verify` command re-run every decision and name the first that differs: see [re-run every decision](https://dev.tokenisedgbp.com/receipts.md). Receipts are now version 2, and `ReceiptLedger.recordReceipt` takes the policy as its second argument.
- x402 payments under an AP2 v0.2 Checkout or Payment Mandate: pass `mandate`, and the spend guard refuses a payment the mandate does not allow. The policy's new `mandates.keys` lists whose mandates it accepts, and the receipt names the mandate. See [pay under an AP2 mandate](https://dev.tokenisedgbp.com/mandates.md).

## tgbp-kit 0.1.0 for Python, 27 October 2026

- First release: a typed Python client for the tGBP mint, redeem and swap API. Install it with `pip install tgbp-kit`.

## @bcptechnologies/tgbp-kit 0.2.1, 26 October 2026

- The token registry lists test tGBP on Base Sepolia: `getEvmToken('base-sepolia')`.

## @bcptechnologies/tgbp-kit 0.1.2, 23 October 2026

- First release on npm: the token registry, balances, transfers and watchers on EVM chains and Solana, the typed client for the mint, redeem and swap API, the `tgbp-mcp` server and agent skills behind a client-side spend policy, and x402 helpers for Base Sepolia.
