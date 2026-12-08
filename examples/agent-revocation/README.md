# Revocation timing run

Measures how long a revoked agent keeps paying. The script registers an agent with the tGBP API
sandbox and revokes it. It then logs when the kit's spend guard and the facilitator's credential
check first refuse an x402 payment on Base Sepolia. Each must refuse within 15 seconds of the
revoke call.

```sh
TGBP_API_KEY=<sandbox API key of a KYB-approved client> pnpm agent:revocation
```

The run signs nothing and moves no tGBP, because both refusals come before a payment is signed.
The agent's wallet is a random address, and its key pair exists only in the process. The log goes
to stdout and to `run-<time>.log` in this folder. A passing run ends with a `PASS` line that gives
both times.

[Revoke an agent](https://dev.tokenisedgbp.com/revoke-an-agent) explains what a revocation does.
