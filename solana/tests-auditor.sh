#!/bin/bash
# A mint with an AUDITOR: the issuer names an auditor key; the auditor decrypts every confidential transfer on the
# mint, and each of the company's payments must match the company's own books, transaction by transaction.
# Local chain only (see README.md for the validator command).
set -uo pipefail
cd "$(dirname "$0")"
B=./target/release/cbooks-solana
URL=http://127.0.0.1:8899
AK=runs/keys-auditor
PUB=$($B auditor-key $AK)
AUDITOR="$PUB" bash scenario.sh audited >/dev/null 2>&1 || { echo "scenario failed"; exit 1; }
source runs/audited/state.env
$B "$URL" runs/keys-company "$ACCT_company" runs/audited/plan.txt runs/audited/state.env --csv runs/audited/company-ledger.csv >/dev/null
$B audit "$URL" $AK "$MINT" runs/audited/state.env --csv runs/audited/auditor.csv | tail -1
python3 -I - <<'PY'
import csv
from decimal import Decimal
books = [r for r in csv.DictReader(open("runs/audited/company-ledger.csv")) if r["movement"] in ("paid", "received") and r["visibility"] == "private"]
seen = {r["transaction"]: r for r in csv.DictReader(open("runs/audited/auditor.csv"))}
bad = [r["transaction"][:10] for r in books if r["transaction"] not in seen or Decimal(seen[r["transaction"]]["amount"] or "-1") != abs(Decimal(r["amount"]))]
print(f"{len(books)} confidential payments in the company's books; the auditor read {len(seen)} transfers on the mint")
print("PASS  the auditor's reading matches the company's books, payment by payment" if books and not bad else f"FAIL  differ: {bad}")
raise SystemExit(1 if bad or not books else 0)
PY
$B auditor-key runs/keys-not-auditor >/dev/null
if $B audit "$URL" runs/keys-not-auditor "$MINT" runs/audited/state.env >/dev/null; then echo "FAIL  a key that is not the auditor's read the transfers"; exit 1
else echo "PASS  a key that is not the mint's auditor decrypts nothing"; fi
