#!/bin/bash
# A local Tempo chain and one zone on it, built from Tempo's own source (src/tempo). Nothing public.
#   bash local.sh        (stop: bash local.sh stop)
# The key below is the well-known first Anvil development key, used by Tempo's own localnet; local only.
cd "$(dirname "$0")"
# Tempo's node and zone, built from Tempo's own source (cargo build --release in a checkout of tempoxyz/tempo):
TEMPO_BIN="${TEMPO_BIN:-$(pwd)/src/tempo/target/release}"
pkill -f "tempo-zone dev" 2>/dev/null; pkill -f "tempo node --dev" 2>/dev/null
[ "${1:-}" = stop ] && exit 0
sleep 2
rm -rf l1 /tmp/tempo-zone-dev
DEV=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
nohup "$TEMPO_BIN/tempo" node --dev --dev.block-time 1sec --datadir "$(pwd)/l1" \
  --log.file.directory "$(pwd)/l1/logs" --tempo.bootnodes-endpoint none --disable-discovery --no-persist-peers \
  --http --http.addr 127.0.0.1 --http.port 8545 --http.api all --ws --ws.addr 127.0.0.1 --ws.port 8546 --ws.api all \
  --builder.gaslimit 3000000000 --faucet.enabled --faucet.private-key $DEV --faucet.amount 1000000000000000 \
  --faucet.node-address http://127.0.0.1:8545 --faucet.address 0x20c0000000000000000000000000000000000000 \
  0x20c0000000000000000000000000000000000001 > l1.log 2>&1 &
for _ in $(seq 1 60); do curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber"}' http://127.0.0.1:8545 | grep -q result && break; sleep 1; done
echo "tempo chain up"
# The dev chain's dollars carry an allow-all transfer policy the zone factory cannot see until it is recorded in
# Tempo's policy registry (TIP-403); this public call records it.
cast send 0x403C000000000000000000000000000000000000 "migrateTransferPolicyIds(address[])" \
  "[0x20C0000000000000000000000000000000000000,0x20C0000000000000000000000000000000000001]" \
  --private-key $DEV --rpc-url http://127.0.0.1:8545 >/dev/null || { echo "policy step failed"; exit 1; }
nohup "$TEMPO_BIN/tempo-zone" dev --l1.rpc-url ws://127.0.0.1:8546 > zone.log 2>&1 &
up=
for _ in $(seq 1 120); do curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' http://127.0.0.1:9545 | grep -q result && { up=1; break; }; sleep 1; done
[ -n "$up" ] || { echo "zone did not start; see zone.log"; exit 1; }
# Payments inside a zone are off until the portal's admin (the dev key, here) turns them on.
cast send 0x5ad0000000000000000000000000000000000001 "setTransfersEnabled(bool)" true --private-key $DEV \
  --rpc-url http://127.0.0.1:8545 >/dev/null || { echo "could not enable zone transfers"; exit 1; }
echo "zone up, transfers enabled (the zone sees it once it settles that Tempo block, about a minute)"
