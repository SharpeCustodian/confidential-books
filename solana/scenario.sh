#!/bin/bash
# One business month on a private local chain (never a public network), on a NEW mint each run so runs never mix.
#   bash scenario.sh <run name>
# The company: funded 100,000 in the open, moves it to confidential, pays contractors, is paid by a customer,
# withdraws some back to public. Writes runs/<name>/state.env: the mint, and each party's account on it.
# SECOND="250.00" (environment): the company also pays that much to a second account of its own on the same mint (at an
# address of its own, not the associated one).
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
URL=http://127.0.0.1:8899
K=keys
RUN=runs/$1
mkdir -p "$RUN"
key() { solana-keygen pubkey "$K/$1.json"; }
# The issuer is the tool's default signer: a mint with a transfer fee or hook takes its authorities from it.
CFG=runs/issuer-cli.yml
solana config set --config "$CFG" --keypair "$K/issuer.json" --url "$URL" >/dev/null
T() { spl-token --config "$CFG" --url "$URL" --program-2022 "$@"; }
# Throwaway keys for the local chain, made on first run (never used anywhere else; kept out of git).
mkdir -p "$K"
for who in issuer company alice bob carol customer; do
  [ -f "$K/$who.json" ] || solana-keygen new --no-bip39-passphrase --silent --force -o "$K/$who.json" >/dev/null
done
PARTIES="company alice bob carol customer"
for who in issuer $PARTIES; do solana airdrop 5 "$(key $who)" --url "$URL" >/dev/null; done

# LIKE=pyusd (environment): the mint is set up exactly as PYUSD and USDG are on Solana mainnet:
# confidential transfers with MANUAL approval (the issuer approves each account), a transfer fee configured at 0 basis
# points (which makes every confidential payment the "with fee" kind), a permanent delegate, a transfer hook with no
# program. A real PYUSD payment carries the fee form; without LIKE the mint is a plain one.
MINT_FLAGS=(--enable-confidential-transfers auto); FEE_FLAG=()
# A mint with a transfer fee takes the fee form of a confidential payment: the tool sends it given the expected fee.
[ "${LIKE:-}" = "pyusd" ] && FEE_FLAG=(--expected-fee 0)
[ "${LIKE:-}" = "pyusd" ] && MINT_FLAGS=(--enable-confidential-transfers manual --transfer-fee-basis-points 0 \
  --transfer-fee-maximum-fee 0 --enable-permanent-delegate --enable-transfer-hook)
# FEE=100 (environment): the mint keeps that many basis points of every payment, 20.00 at most, out of what arrives.
[ -n "${FEE:-}" ] && MINT_FLAGS+=(--transfer-fee-basis-points "$FEE" --transfer-fee-maximum-fee 20)
MINT=$(T create-token --decimals 6 "${MINT_FLAGS[@]}" --mint-authority "$K/issuer.json" \
  --fee-payer "$K/issuer.json" --output json | python3 -c "import sys,json;print(json.load(sys.stdin)['commandOutput']['address'])")
echo "MINT=$MINT" > "$RUN/state.env"
# AUDITOR=<base64 ElGamal public key> (environment): the issuer names an auditor who can decrypt every transfer.
if [ -n "${AUDITOR:-}" ]; then
  T update-confidential-transfer-settings --auditor-pubkey "$AUDITOR" --confidential-transfer-authority "$K/issuer.json" \
    --fee-payer "$K/issuer.json" "$MINT" >/dev/null
fi
for who in $PARTIES; do
  T create-account "$MINT" --owner "$(key $who)" --fee-payer "$K/issuer.json" >/dev/null
  ACCT=$(T address --token "$MINT" --owner "$(key $who)" --verbose --output json \
    | python3 -c "import sys,json;print(json.load(sys.stdin)['associatedTokenAddress'])")
  T configure-confidential-transfer-account --address "$ACCT" --owner "$K/$who.json" --fee-payer "$K/issuer.json" >/dev/null
  [ "${LIKE:-}" = "pyusd" ] && T approve-confidential-transfer-account --address "$ACCT" --confidential-transfer-authority "$K/issuer.json" \
    --fee-payer "$K/issuer.json" >/dev/null
  echo "ACCT_${who}=$ACCT" >> "$RUN/state.env"
done
if [ -n "${SECOND:-}" ]; then
  solana-keygen new --no-bip39-passphrase --silent --force -o "$RUN/second.json" >/dev/null
  T create-account "$MINT" "$RUN/second.json" --owner "$(key company)" --fee-payer "$K/issuer.json" >/dev/null
  ACCT=$(solana-keygen pubkey "$RUN/second.json")
  T configure-confidential-transfer-account --address "$ACCT" --owner "$K/company.json" --fee-payer "$K/issuer.json" >/dev/null
  [ "${LIKE:-}" = "pyusd" ] && T approve-confidential-transfer-account --address "$ACCT" --confidential-transfer-authority "$K/issuer.json" \
    --fee-payer "$K/issuer.json" >/dev/null
  echo "ACCT_second=$ACCT" >> "$RUN/state.env"
fi
source "$RUN/state.env"
acct() { eval echo "\$ACCT_$1"; }

fund() { # owner amount: minted in the open, then moved to the confidential balance
  T mint "$MINT" "$2" "$(acct $1)" --mint-authority "$K/issuer.json" --fee-payer "$K/issuer.json" >/dev/null
  T deposit-confidential-tokens "$MINT" "$2" --address "$(acct $1)" --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
  T apply-pending-balance --address "$(acct $1)" --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
}
send() { # from to amount [memo]: a confidential transfer, with what the payer writes on it
  [ -n "${FEE:-}" ] && FEE_FLAG=(--expected-fee "$(python3 -c "from decimal import *; f=(Decimal('$3')*$FEE/10000).quantize(Decimal('0.000001'), ROUND_UP); print(min(f, Decimal(20)))")")
  # spl-token cannot put a memo on a confidential payment (test/memo says why); nor does that tool know the fee form
  if [ -n "${4:-}" ] && [ "${LIKE:-}" != "pyusd" ] && [ -z "${FEE:-}" ]; then
    test/memo/target/release/pay-with-memo "$URL" "$MINT" "$K/$1.json" "$(acct $1)" "$(acct $2)" "$(awk "BEGIN { printf \"%.0f\", $3 * 1000000 }")" "$4" >/dev/null; return
  fi
  T transfer "$MINT" "$3" "$(acct $2)" --confidential ${FEE_FLAG[@]+"${FEE_FLAG[@]}"} --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
}
apply() { # account [owner, if not the account's own name]
  T apply-pending-balance --address "$(acct $1)" --owner "$K/${2:-$1}.json" --fee-payer "$K/${2:-$1}.json" >/dev/null; }

fund company 100000
fund customer 5000
send company alice 2500.00
send company bob 3100.50
send company carol 1875.25
send customer company 1234.56 INV-2041
send company alice 400.00 "for invoice A-77"
apply company
T withdraw-confidential-tokens "$MINT" 5000 --address "$(acct company)" --owner "$K/company.json" --fee-payer "$K/company.json" >/dev/null
[ -z "${SECOND:-}" ] || send company second "$SECOND"
# With a fee carol's payment stays pending: its low 16 bits are fewer than the fee's, and spl-token 5.7 cannot decrypt a part below zero.
for who in alice bob ${FEE:-carol}; do [ "$who" = "${FEE:-}" ] || apply "$who"; done
if [ -n "${SECOND:-}" ]; then apply second company; fi
# The books read finalized state only: the run is done when everything it did is final (about 32 slots here).
target=$(solana slot --url "$URL" --commitment confirmed)
until [ "$(solana slot --url "$URL" --commitment finalized)" -ge "$target" ]; do sleep 1; done
echo "run $1 done"
