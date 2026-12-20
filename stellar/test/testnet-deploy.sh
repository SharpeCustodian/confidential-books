#!/usr/bin/env bash
# Deploys OpenZeppelin's confidential token suite on Stellar TESTNET for the reader's end-to-end test, following
# examples/confidential/README.md (direct deployment, no factory): an underlying asset and its SAC, the verifier with the
# register, withdraw and transfer keys, the auditor registry with an auditor key of the test's own (a fresh secret, not the README's
# example), an allowlist and a compliant token; Alice and Bob listed, trustlines open, funded with the underlying.
#   OZ=<stellar-contracts checkout, contracts built> CFG=<scratch config dir> bash test/testnet-deploy.sh
# Test funds only (Friendbot). Keys stay in $CFG; writes $CFG/deployment.json.
set -euo pipefail
S="stellar --config-dir $CFG"
N="--network testnet"
W=$OZ/target/wasm32v1-none/release
mkdir -p "$CFG"
for k in admin issuer alice bob; do $S keys generate "$k" --fund $N >/dev/null 2>&1 || true; echo "$k $($S keys address $k)"; done
ASSET=CONF:$($S keys address issuer)
$S contract asset deploy --asset "$ASSET" --alias underlying --source admin $N >/dev/null
echo "underlying $($S contract alias show underlying $N)"
$S contract deploy --alias verifier --wasm $W/confidential_verifier_example.wasm --source admin $N -- --admin admin --manager admin >/dev/null
for pair in register:0 withdraw:1 transfer:2; do
  $S contract invoke --id verifier --source admin $N -- register_verification_key --circuit_type "${pair#*:}" \
     --verification_key-file-path "$OZ/packages/confidential/circuits/vks/${pair%:*}.vk.bin" --operator admin >/dev/null
done
echo "verifier $($S contract alias show verifier $N) (keys: register, withdraw, transfer)"
$S contract deploy --alias auditor --wasm $W/confidential_auditor_example.wasm --source admin $N -- --admin admin --manager admin >/dev/null
$S contract invoke --id auditor --source admin $N -- register_key --auditor_id 0 --point "$(cat $CFG/auditor.pub)" --operator admin >/dev/null
echo "auditor $($S contract alias show auditor $N) (id 0: the test's key)"
$S contract deploy --alias allowlist --wasm $W/confidential_allowlist_policy_example.wasm --source admin $N -- --admin admin --manager admin >/dev/null
AL=$($S contract alias show allowlist $N)
$S contract deploy --alias token --wasm $W/confidential_compliant_token_example.wasm --source admin $N -- --admin admin --underlying_asset underlying \
   --verifier verifier --auditor auditor --compliance "{\"policy\": \"$AL\", \"sac_passthrough\": true}" >/dev/null
echo "token $($S contract alias show token $N)"
for who in alice:10000000000 bob:1000000000; do
  k=${who%:*}
  $S contract invoke --id allowlist --source admin $N -- allow --account "$k" --operator admin >/dev/null
  $S tx new change-trust --source "$k" --line "$ASSET" $N >/dev/null
  $S contract invoke --id underlying --source issuer $N -- mint --to "$k" --amount "${who#*:}" >/dev/null
done
cat > "$CFG/deployment.json" <<JSON
{ "token": "$($S contract alias show token $N)", "underlying": "$($S contract alias show underlying $N)", "verifier": "$($S contract alias show verifier $N)",
  "auditor": "$($S contract alias show auditor $N)", "allowlist": "$AL", "alice": "$($S keys address alice)", "bob": "$($S keys address bob)",
  "issuer": "$($S keys address issuer)", "asset": "$ASSET" }
JSON
echo "deployment written"
