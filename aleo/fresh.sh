#!/bin/bash
# The whole Aleo proof from nothing: a fresh devnode, the token deployed, the month run.
#   bash fresh.sh
set -euo pipefail
cd "$(dirname "$0")"
# Leo 4.4.6: in tools/bin, or wherever LEO points (cargo install leo-lang@4.4.6)
export LEO="${LEO:-$(pwd)/tools/bin/leo}"
export PATH="$(dirname "$LEO"):$PATH"
DEV=APrivateKey1zkp8CZNn3yeCseEtxuVPbDCwSyhGW6yZKUYKfgXmcpoGPWH   # Aleo's published local-devnet key
pkill -f "leo devnode start" || true
sleep 3
rm -rf runs
nohup leo devnode start --private-key "$DEV" -s "$(pwd)/ledger" -c -v 0 > devnode.log 2>&1 &
for _ in $(seq 1 60); do curl -s http://127.0.0.1:3030/testnet/block/height/latest >/dev/null && break; sleep 1; done
sleep 5
(cd books_token && leo deploy --broadcast --network testnet --endpoint http://127.0.0.1:3030 --private-key "$DEV" --devnet -y >/dev/null 2>&1)
echo "deployed"
# The test accounts: made once by the reader's own generator, each file readable by this user only, never printed.
mkdir -p keys
for n in company alice bob carol customer; do [ -f "keys/$n.json" ] || ./books/target/release/aleo-books new-key "keys/$n.json" >/dev/null; done
# The names file, from the keys (addresses only), and the devnet issuer's published address
python3 -I - <<'PY'
import json
names = {n: json.load(open(f"keys/{n}.json"))["address"] for n in ("company", "alice", "bob", "carol", "customer")}
issuer = [l for l in open("names.env") if l.startswith("ACCT_issuer=")]
open("names.env", "w").write("".join(f"ACCT_{n}={a}\n" for n, a in names.items()) + "".join(issuer))
PY
python3 scenario.py
