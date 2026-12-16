#!/bin/bash
# The books' test run: good months tie out, every planted problem is caught by name. Local chain only.
#   bash tests.sh        (with the local validator running; see README.md)
set -uo pipefail
cd "$(dirname "$0")"
B=./target/release/cbooks-solana
URL=http://127.0.0.1:8899
pass=0; fail=0
check() { # name, expected exit (0 or 1), required text ("" for none), then the books arguments
  local name=$1 want=$2 needle=$3; shift 3
  out=$($B "$URL" "$@" 2>&1); got=$?
  if [ "$got" = "$want" ] && { [ -z "$needle" ] || grep -q -- "$needle" <<<"$out"; }; then
    echo "PASS  $name"; pass=$((pass + 1))
  else
    echo "FAIL  $name (exit $got, wanted $want; looked for: $needle)"; echo "$out" | tail -8 | sed 's/^/      /'; fail=$((fail + 1))
  fi
}

echo "setting up two months (a clean one, and one with a payment nobody planned)..."
bash scenario.sh clean >/dev/null 2>&1 || { echo "scenario failed"; exit 1; }
printf "pay bob 99.99\n" > runs/planted-actions.txt
bash scenario.sh planted runs/planted-actions.txt >/dev/null 2>&1 || { echo "scenario failed"; exit 1; }

# The books read with the exported DECRYPTION keys only; the wallet keys stay with the wallet.
$B export-keys keys/company.json runs/keys-company >/dev/null || { echo "export failed"; exit 1; }
$B export-keys keys/alice.json runs/keys-alice >/dev/null || { echo "export failed"; exit 1; }
K=runs/keys-company; KAL=runs/keys-alice

C=runs/clean; P=runs/planted
source $C/state.env; CA=$ACCT_company; CAL=$ACCT_alice
source $P/state.env; PA=$ACCT_company

check "a clean month ties out"                      0 "TIES OUT"                  $K "$CA" $C/plan.txt $C/state.env
check "every payment read two ways, agreeing"       0 "two reads agree"           $K "$CA" $C/plan.txt $C/state.env
check "a payment nobody planned is named"           1 "NOT IN PLAN: pay bob"      $K "$PA" $P/plan.txt $P/state.env

cp $C/plan.txt runs/plan-extra.txt; echo "pay carol 500.00" >> runs/plan-extra.txt
check "a planned payment never made is named"      1 "IN PLAN, NOT DONE: pay carol" $K "$CA" runs/plan-extra.txt $C/state.env

sed 's/pay bob 3100.50/pay bob 3100.00/' $C/plan.txt > runs/plan-wrong.txt
check "a wrong amount on the plan is caught"        1 "NOT IN PLAN: pay bob"      $K "$CA" runs/plan-wrong.txt $C/state.env

check "someone else's key reads nothing"            1 "DOES NOT TIE OUT"          $KAL "$CA" $C/plan.txt $C/state.env

printf "receive company 2500.00\nreceive company 400.00\n" > runs/plan-alice.txt
check "a contractor's own books tie out (payments in)" 0 "TIES OUT"              $KAL "$CAL" runs/plan-alice.txt $C/state.env

check "the exports are written and the journal balances" 0 "debits .* = credits" $K "$CA" $C/plan.txt $C/state.env --csv runs/t-ledger.csv --journal runs/t-journal.csv

# 29 Nov: a mint set up exactly as PYUSD and USDG are on mainnet (manual approval, a transfer fee at 0, a permanent
# delegate, an empty transfer hook). Every confidential payment on it takes the FEE form, which the books once missed.
LIKE=pyusd bash scenario.sh pyusd >/dev/null 2>&1 || { echo "pyusd-like scenario failed"; exit 1; }
source runs/pyusd/state.env; YA=$ACCT_company
check "a month on a mint set up like mainnet PYUSD ties out" 0 "plan lines done                    6/6" $K "$YA" runs/pyusd/plan.txt runs/pyusd/state.env
check "its fee-form payments are read two ways"     0 "two reads agree"           $K "$YA" runs/pyusd/plan.txt runs/pyusd/state.env

same() { # the exported keys and the wallet key must give the same books, line for line
  diff <($B "$URL" $K "$CA" $C/plan.txt $C/state.env | grep -v '^keys:') <($B "$URL" keys/company.json "$CA" $C/plan.txt $C/state.env | grep -v '^keys:') >/dev/null
}
if same; then echo "PASS  the exported keys read the same books as the wallet key"; pass=$((pass + 1))
else echo "FAIL  the exported keys and the wallet key disagree"; fail=$((fail + 1)); fi

echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
