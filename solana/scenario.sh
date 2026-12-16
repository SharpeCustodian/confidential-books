#!/bin/bash
# One business month on a private local chain (never a public network), on a NEW mint each run so runs never mix.
#   bash scenario.sh <run name> [extra actions file]
# The company: funded 100,000 in the open, moves it to confidential, pays contractors, is paid by a customer,
# withdraws some back to public. Writes runs/<name>/state.env and runs/<name>/plan.txt (what the company meant to do).
# An extra actions file adds lines like "pay bob 99.99" that run but are NOT written into the plan (planted problems).
# MOVES="5000.00" (environment): the company also moves that much to its own account on another chain, by paying a
# bridge's account here (a test key standing in for a bridge); written into the plan as "move 5000.00".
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
if [ -n "${MOVES:-}" ]; then
  [ -f "$K/bridge.json" ] || solana-keygen new --no-bip39-passphrase --silent --force -o "$K/bridge.json" >/dev/null
  PARTIES="$PARTIES bridge"
fi
for who in issuer $PARTIES; do solana airdrop 5 "$(key $who)" --url "$URL" >/dev/null; done

# LIKE=pyusd (environment): the mint is set up exactly as PYUSD and USDG are on Solana mainnet (read 29 Nov):
# confidential transfers with MANUAL approval (the issuer approves each account), a transfer fee configured at 0 basis
# points (which makes every confidential payment the "with fee" kind), a permanent delegate, a transfer hook with no
# program. Our first runs used a plain mint; a real PYUSD payment carries the fee form.
MINT_FLAGS=(--enable-confidential-transfers auto); FEE_FLAG=()
# A mint with a transfer fee takes the fee form of a confidential payment: the tool sends it given the expected fee.
[ "${LIKE:-}" = "pyusd" ] && FEE_FLAG=(--expected-fee 0)
[ "${LIKE:-}" = "pyusd" ] && MINT_FLAGS=(--enable-confidential-transfers manual --transfer-fee-basis-points 0 \
  --transfer-fee-maximum-fee 0 --enable-permanent-delegate --enable-transfer-hook)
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
source "$RUN/state.env"
acct() { eval echo "\$ACCT_$1"; }
: > "$RUN/plan.txt"

fund() { # owner amount: minted in the open, then moved to the confidential balance
  T mint "$MINT" "$2" "$(acct $1)" --mint-authority "$K/issuer.json" --fee-payer "$K/issuer.json" >/dev/null
  T deposit-confidential-tokens "$MINT" "$2" --address "$(acct $1)" --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
  T apply-pending-balance --address "$(acct $1)" --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
}
send() { # from to amount: a confidential transfer
  T transfer "$MINT" "$3" "$(acct $2)" --confidential ${FEE_FLAG[@]+"${FEE_FLAG[@]}"} --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null
}
apply() { T apply-pending-balance --address "$(acct $1)" --owner "$K/$1.json" --fee-payer "$K/$1.json" >/dev/null; }

fund company 100000
fund customer 5000
send company alice 2500.00;   echo "pay alice 2500.00" >> "$RUN/plan.txt"
send company bob 3100.50;     echo "pay bob 3100.50" >> "$RUN/plan.txt"
send company carol 1875.25;   echo "pay carol 1875.25" >> "$RUN/plan.txt"
send customer company 1234.56; echo "receive customer 1234.56" >> "$RUN/plan.txt"
send company alice 400.00;    echo "pay alice 400.00" >> "$RUN/plan.txt"
apply company
T withdraw-confidential-tokens "$MINT" 5000 --address "$(acct company)" --owner "$K/company.json" --fee-payer "$K/company.json" >/dev/null
echo "withdraw 5000.00" >> "$RUN/plan.txt"
for amt in ${MOVES:-}; do send company bridge "$amt"; echo "move $amt" >> "$RUN/plan.txt"; done

# Planted problems: run, never planned.
if [ -n "${2:-}" ]; then
  while read -r verb who amount; do
    [ "$verb" = "pay" ] && send company "$who" "$amount"
  done < "$2"
fi
for who in alice bob carol; do apply $who; done
echo "run $1 done"
