#!/usr/bin/env bash
# Gives the site's test tGBP faucet a fresh hot wallet on Base Sepolia: it makes
# a new key, sets it as the Worker secret FAUCET_PRIVATE_KEY, then funds the new
# address with test tGBP and Base Sepolia ETH from a funder Foundry keystore.
# The key goes straight from cast to wrangler and is never printed or written.
# Run it again to rotate the key. The old wallet keeps its leftover test funds,
# and nothing holds its key any more.
#
# Usage: CLOUDFLARE_ACCOUNT_ID=<id> scripts/faucet-wallet.sh <funder keystore name or path>
#        scripts/faucet-wallet.sh --dry-run <funder>
#        The dry run asks for the funder password, checks the chain and the
#        funder's balances, and changes nothing. It does not check Cloudflare.
# Env:   FAUCET_FUND_TGBP (default 2000: DAILY_DRIP_LIMIT in site/worker/faucet.ts
#        times FAUCET_DRIP_TGBP in src/faucet), FAUCET_FUND_ETH (default 0.02),
#        FAUCET_RPC_URL (default Base Sepolia's public RPC), WRANGLER (default
#        "npx wrangler@4.119.0"), FUNDER_PASSWORD_FILE (default: prompt).
set -euo pipefail

fail() {
  echo "faucet-wallet: $*" >&2
  exit 1
}

dry_run=false
if [[ "${1:-}" == --dry-run ]]; then
  dry_run=true
  shift
fi
# Exactly one argument, so a trailing --dry-run never runs for real.
[[ $# -eq 1 && "$1" != -* ]] || fail "usage: scripts/faucet-wallet.sh [--dry-run] <funder keystore name or path>"
funder="$1"
# A path names a keystore file; a bare name is a Foundry account name.
if [[ "$funder" == */* ]]; then signer=(--keystore "$funder"); else signer=(--account "$funder"); fi

chain=84532
token=0x27f6c8289550fCE67f6B50BeD1F519966aFE5287 # tGBP on Base Sepolia (src/registry)
rpc="${FAUCET_RPC_URL:-https://sepolia.base.org}"
fund_tgbp="${FAUCET_FUND_TGBP:-2000}"
fund_eth="${FAUCET_FUND_ETH:-0.02}"
read -r -a wrangler <<<"${WRANGLER:-npx wrangler@4.119.0}"
site="$(cd "$(dirname "$0")/../site" && pwd)"

if ! $dry_run; then
  : "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID to the Cloudflare account of the site Worker}"
fi
chain_id="$(cast chain-id --rpc-url "$rpc")"
[[ "$chain_id" == "$chain" ]] || fail "FAUCET_RPC_URL is chain $chain_id, not Base Sepolia ($chain)"

# Ask for the funder's password once, and keep it in a private temp file for the
# keystore reads below. FUNDER_PASSWORD_FILE skips the prompt.
password_file="${FUNDER_PASSWORD_FILE:-}"
if [[ -z "$password_file" ]]; then
  read -r -s -p "Password for the funder keystore $funder: " password || fail "no funder password given; set FUNDER_PASSWORD_FILE"
  echo
  password_file="$(mktemp)"
  trap 'rm -f "$password_file"' EXIT
  printf '%s' "$password" >"$password_file"
  unset password
fi
signer+=(--password-file "$password_file")

balance_of() { cast call "$token" 'balanceOf(address)(uint256)' "$1" --rpc-url "$rpc" | awk '{print $1}'; }
# Wei amounts overflow bash integers, so python compares them.
at_least() { python3 -I -c 'import sys; a, b = map(int, sys.argv[1:]); sys.exit(0 if a >= b else 1)' "$1" "$2"; }

need_tgbp="$(cast to-wei "$fund_tgbp")"
need_eth="$(cast to-wei "$fund_eth")"
if ! { at_least "$need_tgbp" 1 && at_least "$need_eth" 1; }; then
  fail "FAUCET_FUND_TGBP and FAUCET_FUND_ETH must be above zero"
fi

from="$(cast wallet address "${signer[@]}")"
have_tgbp="$(balance_of "$from")"
have_eth="$(cast balance "$from" --rpc-url "$rpc")"
echo "funder $from holds $(cast from-wei "$have_tgbp") tGBP and $(cast from-wei "$have_eth") ETH"
# 0.001 ETH covers the two sends' own gas many times over on Base Sepolia.
gas_room="$(cast to-wei 0.001)"
need_eth_and_gas="$(python3 -I -c 'import sys; print(sum(map(int, sys.argv[1:])))' "$need_eth" "$gas_room")"
if ! { at_least "$have_tgbp" "$need_tgbp" && at_least "$have_eth" "$need_eth_and_gas"; }; then
  fail "the funder needs $fund_tgbp tGBP and $fund_eth ETH plus gas"
fi
if $dry_run; then
  echo "dry run: would make a new wallet, set FAUCET_PRIVATE_KEY, and send it $fund_tgbp tGBP and $fund_eth ETH"
  exit 0
fi

# Run non-interactively, `secret put` creates a missing Worker instead of
# failing, so first prove the account already has the site Worker.
"${wrangler[@]}" secret list --cwd "$site" >/dev/null ||
  fail "the site Worker is not on Cloudflare account $CLOUDFLARE_ACCOUNT_ID"

wallet="$(cast wallet new --json)"
address="$(jq -r '.[0].address' <<<"$wallet")"
[[ "$address" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "cast wallet new gave no address"
jq -e -r '.[0].private_key | test("^0x[0-9a-f]{64}$")' <<<"$wallet" >/dev/null || fail "cast wallet new gave no key"
# The secret goes first: if a send then fails, no funds sit behind a lost key.
jq -j '.[0].private_key' <<<"$wallet" | "${wrangler[@]}" secret put FAUCET_PRIVATE_KEY --cwd "$site"
unset wallet
echo "FAUCET_PRIVATE_KEY now holds the key for $address"

# A rerun makes another wallet and abandons whatever reached this one, so a
# failure from here on says to top this address up by hand instead.
top_up="The Worker already uses $address. Check its balances and top it up by hand; running this again abandons what reached it."
trap 'echo "faucet-wallet: funding stopped. $top_up" >&2' ERR
# Inline, not a function: the ERR trap does not reach inside functions.
cast send "${signer[@]}" --rpc-url "$rpc" --chain "$chain" --json "$address" --value "$need_eth" |
  jq -r '"sent ETH: " + .transactionHash'
cast send "${signer[@]}" --rpc-url "$rpc" --chain "$chain" --json "$token" 'transfer(address,uint256)' "$address" "$need_tgbp" |
  jq -r '"sent tGBP: " + .transactionHash'
got_tgbp="$(balance_of "$address")"
got_eth="$(cast balance "$address" --rpc-url "$rpc")"
if ! { at_least "$got_tgbp" "$need_tgbp" && at_least "$got_eth" "$need_eth"; }; then
  fail "$address shows $got_tgbp tGBP wei and $got_eth ETH wei, short of the amounts sent. $top_up"
fi
echo "faucet wallet $address holds $(cast from-wei "$got_tgbp") tGBP and $(cast from-wei "$got_eth") ETH"
