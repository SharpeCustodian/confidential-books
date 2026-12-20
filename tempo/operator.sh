#!/bin/bash
# The zone operator's one-time setup for read-only readers (Tempo's ZoneIdentity, T15), on the LOCAL zone:
# the portal names a registrar on Tempo, the registrar gets a zone balance (zone transactions need one), and it creates
# the company's org with the company as admin (org 1). The dev key is the well-known Anvil key; local only.
set -euo pipefail
cd "$(dirname "$0")"
DEV=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
COMPANY=$(grep ACCT_company names.env | cut -d= -f2)
cast send 0x5ad0000000000000000000000000000000000001 "setIdentityConfig(address,bool)" "$(cast wallet address $DEV)" false \
  --private-key $DEV --rpc-url http://127.0.0.1:8545 >/dev/null
node operator-fund.mjs >/dev/null
for _ in $(seq 1 120); do   # the zone sees the registrar once it settles that Tempo block
  if cast send 0x1c00000000000000000000000000000000000003 "createOrg(address)" "$COMPANY" --private-key $DEV \
       --rpc-url http://127.0.0.1:9545 --gas-limit 1000000 --gas-price 0 --priority-gas-price 0 2>/dev/null | grep -q "status *1"; then
    echo "org 1 created; the company is its admin"; exit 0
  fi
  sleep 2
done
echo "could not create the org"; exit 1
