#!/usr/bin/env bash
# Gives the site's test tGBP faucet a fresh hot wallet on Base Sepolia: it makes
# a new key, sets it as the Worker secret FAUCET_PRIVATE_KEY, then funds the new
# address with test tGBP and Base Sepolia ETH from a funder Foundry keystore.
# The key goes straight from cast to wrangler and is never printed or written.
# Run it again to rotate the key; the old wallet's leftover test funds stay put.
#
# Usage: CLOUDFLARE_ACCOUNT_ID=<id> scripts/faucet-wallet.sh <funder keystore name or path>
#        scripts/faucet-wallet.sh --dry-run <funder>   checks balances, changes nothing
# Env:   FAUCET_FUND_TGBP (default 2000, a full day of drips), FAUCET_FUND_ETH
#        (default 0.02), FAUCET_RPC_URL (default Base Sepolia's public RPC),
#        WRANGLER (default "npx wrangler"), FUNDER_PASSWORD_FILE (default: prompt).
set -euo pipefail

dry_run=false
if [[ "${1:-}" == --dry-run ]]; then
  dry_run=true
  shift
fi
funder="${1:?usage: scripts/faucet-wallet.sh [--dry-run] <funder keystore name or path>}"
# A path names a keystore file; a bare name is a Foundry account name.
if [[ "$funder" == */* ]]; then signer=(--keystore "$funder"); else signer=(--account "$funder"); fi

token=0x27f6c8289550fCE67f6B50BeD1F519966aFE5287 # tGBP on Base Sepolia (src/registry)
rpc="${FAUCET_RPC_URL:-https://sepolia.base.org}"
fund_tgbp="${FAUCET_FUND_TGBP:-2000}"
fund_eth="${FAUCET_FUND_ETH:-0.02}"
read -r -a wrangler <<<"${WRANGLER:-npx wrangler}"

cd "$(dirname "$0")/.."
$dry_run || : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID to the Cloudflare account of the site Worker}"

chain_id="$(cast chain-id --rpc-url "$rpc")"
if [[ "$chain_id" != 84532 ]]; then
  echo "faucet-wallet: $rpc is chain $chain_id, not Base Sepolia (84532)" >&2
  exit 1
fi

# Ask for the funder's password once, and keep it in a private temp file for the
# three keystore reads below. FUNDER_PASSWORD_FILE skips the prompt.
password_file="${FUNDER_PASSWORD_FILE:-}"
if [[ -z "$password_file" ]]; then
  read -r -s -p "Password for the funder keystore $funder: " password
  echo
  password_file="$(mktemp)"
  trap 'rm -f "$password_file"' EXIT
  printf '%s' "$password" >"$password_file"
  unset password
fi
signer+=(--password-file "$password_file")

balance_of() { cast call "$token" 'balanceOf(address)(uint256)' "$1" --rpc-url "$rpc" | awk '{print $1}'; }

from="$(cast wallet address "${signer[@]}")"
need_tgbp="$(cast to-wei "$fund_tgbp")"
need_eth="$(cast to-wei "$fund_eth")"
have_tgbp="$(balance_of "$from")"
have_eth="$(cast balance "$from" --rpc-url "$rpc")"
echo "funder $from holds $(cast from-wei "$have_tgbp") tGBP and $(cast from-wei "$have_eth") ETH"
# The ETH check leaves room for the two sends' own gas.
enough='import sys; t, nt, e, ne = map(int, sys.argv[1:]); sys.exit(0 if t >= nt and e >= ne + 10**15 else 1)'
if ! python3 -c "$enough" "$have_tgbp" "$need_tgbp" "$have_eth" "$need_eth"; then
  echo "faucet-wallet: the funder needs $fund_tgbp tGBP and $fund_eth ETH plus gas" >&2
  exit 1
fi
if $dry_run; then
  echo "dry run: would make a new wallet, set FAUCET_PRIVATE_KEY, and send it $fund_tgbp tGBP and $fund_eth ETH"
  exit 0
fi

wallet="$(cast wallet new --json)"
address="$(jq -r '.[0].address' <<<"$wallet")"
# The secret goes first: if a send then fails, no funds sit behind a lost key.
jq -j '.[0].private_key' <<<"$wallet" | "${wrangler[@]}" secret put FAUCET_PRIVATE_KEY --cwd site
unset wallet
echo "FAUCET_PRIVATE_KEY now holds the key for $address"

cast send "${signer[@]}" --rpc-url "$rpc" "$address" --value "$need_eth" >/dev/null
cast send "${signer[@]}" --rpc-url "$rpc" "$token" 'transfer(address,uint256)' "$address" "$need_tgbp" >/dev/null
echo "faucet wallet $address holds $(cast from-wei "$(balance_of "$address")") tGBP and $(cast from-wei "$(cast balance "$address" --rpc-url "$rpc")") ETH"
