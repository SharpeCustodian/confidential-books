#!/bin/bash
# The readers' tests, each from nothing: its network, its scenario, the shared test through the front door.
#
#   bash test.sh                  core and access, and every reader that runs on a local network
#   bash test.sh zama stellar     those only; the ones on public test networks (below) run only when named
#
# It runs from a copy of this folder, so the code can be edited while it runs, and says SKIPPED for a reader whose needs
# are not met: never a silent pass. What comes from elsewhere is looked for where these say (each reader's README says how to get it):
#   WORK              a scratch folder for chains, keys and books              (a new one by default)
#   OPENSSL           OpenSSL 3.5 or later, where `openssl` is not              access
#   SOLANA_PROGRAMS   token2022-mainnet.so and record-mainnet.so               solana
#   LEO               leo 4.4.6                                                aleo
#   TEMPO_BIN         a built Tempo checkout's target/release                  tempo
#   SPLICE_DARS       splice's daml/dars, with dpm on the PATH                 canton
#   EERC, RAILGUN, FHENIX   checkouts of their contracts, installed            eerc, railgun, fhenix
#   AZTEC             a folder with Node 26 (node/) and Aztec installed        aztec
#   MNEMONIC_FILE     a test mnemonic with test money                          hinkal, inco, coti
#   COTI_ARTIFACTS, STEALTH_OUT, OZ and CFG, MAGICBLOCK_KEYS                   coti, inco, stellar, magicblock
#   RINGS_KEYS, HELIUS_DEVNET  the test accounts' .keys (the company with devnet SOL); a Helius devnet RPC with its key   rings
#   LIQUID_KEYS       the test wallets' .keys (the company with test L-BTC)                                              liquid
#   MNEMONIC_FILE also funds fairblock: Base Sepolia ETH and some 7 of Circle's test USDC                                 fairblock
#   BUBBLE            Soda Labs' example project, made ready by bubble/test/scenario/prepare.sh; MNEMONIC_FILE (Sepolia ETH) bubble
set -uo pipefail
{   # read whole before any of it runs: bash reads a script as it goes, and this one may be edited meanwhile
LOCAL="core access stealth zama eerc fhenix railgun aztec canton tempo aleo solana" PUBLIC="inco coti stellar magicblock hinkal rings aptos liquid bubble fairblock"
WORK="${WORK:-$(mktemp -d "${TMPDIR:-/tmp}/cbooks-test.XXXXXX")}"; mkdir -p "$WORK"
COPY="$WORK/copy-$$"; mkdir -p "$COPY"
cp -Rc "$(cd "$(dirname "$0")" && pwd)/." "$COPY" 2>/dev/null || cp -R "$(cd "$(dirname "$0")" && pwd)/." "$COPY"     # copy-on-write where the disk can
echo "testing $(git -C "$COPY" log -1 --format="%h %s" | cut -c1-90)$([ -z "$(git -C "$COPY" status --porcelain)" ] || echo ", WITH UNCOMMITTED CHANGES")"
STARTED=(); stop() { for p in ${STARTED[@]+"${STARTED[@]}"}; do pkill -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done; STARTED=(); }
trap 'stop; rm -rf "$COPY"' EXIT; trap 'exit 130' INT TERM

# start <log> <folder> <command…>: in the background, remembered by its process id
start() { local log="$1" dir="$2"; shift 2; (cd "$dir" && exec "$@") > "$log" 2>&1 & STARTED+=($!); }
# A network that leaves processes of its own behind is stopped by its port at the end, and only where the port was free
# when its test began: never a process that was there before.
# until_up <seconds> <command…>: until the command succeeds, or the network started last has died
until_up() { local n="$1"; shift; for _ in $(seq "$n"); do "$@" >/dev/null 2>&1 && return 0; kill -0 "${STARTED[${#STARTED[@]}-1]}" 2>/dev/null || { echo "its network did not start"; return 1; }; sleep 1; done; echo "its network did not answer in $n seconds"; return 1; }
free() { ! lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 || { echo "port $1 is taken"; return 1; }; }
evm() { curl -sf -m 2 -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8545 | grep -q result; }
need() { local v; for v in "$@"; do [ -n "${!v:-}" ] && [ -e "${!v}" ] || { echo "SKIPPED: set $v"; exit 77; }; done; }
# conform [case] [host…]: the shared test, which fails too where a reader contacts a host that is not this machine, one of the
# case's endpoints or one of those named here: the network's own service, which the reader's README names
conform() { local file="$OUT/${1:-conformance-case.json}"; [ $# = 0 ] || shift; : > "$OUT/outside"
    (cd "$COPY/core" && ALLOWED="$(hosts "$file"),$(IFS=,; echo "$*")" OUTSIDE="$OUT/outside" NODE_OPTIONS="--require $COPY/test/outside.cjs" npx tsx cbooks.ts conform "$file" --timeout 120 --out "$OUT/books") || return 1
    [ ! -s "$OUT/outside" ] || { echo "FAIL     contacted outside its endpoints:" $(cut -d' ' -f1 "$OUT/outside" | sort -u); return 1; };
    (cd "$COPY/core" && npx tsx test/halves.ts "$file") && lies "$file"; }
# types <reader>: the types of a TypeScript reader's source, which tsx runs without looking at
types() { [ -f "$COPY/$1/src/adapter.ts" ] || return 0; [ ! -f "$COPY/$1/tsconfig.json" ] || { (cd "$COPY/$1" && npx tsc --noEmit -p .); return; }
    echo "{ \"extends\": \"./tsconfig.json\", \"include\": [\"../$1/src/**/*.ts\"] }" > "$COPY/core/tsconfig.$1.json" && (cd "$COPY/core" && npx tsc --noEmit -p "tsconfig.$1.json"); }
hosts() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).cases.flatMap(c => c.request.endpoints ?? []).map(e => new URL(e).hostname).join()' "$1"; }
cases() { (cd "$COPY/$1" && npx tsx test/conformance.ts) && conform "conformance-case.json" "${@:2}"; }
# lies <case>: with LIES=<how many> set, each read again and again through an endpoint that lies once (core/test/lies.ts): hours for all
lies() { [ -z "${LIES:-}" ] || (cd "$COPY/core" && npx tsx test/lies.ts "$1" --most $LIES); }       # or LIES="100 --alone"
hardhat() { free 8545 && start "$OUT/chain.log" "$1" npx hardhat node "${@:2}" && until_up 120 evm; }

t_core() { cd "$COPY/core" && npx tsc --noEmit -p . && npm test && npx tsx test/months.test.ts 60 $RANDOM "$OUT/months" && python3 -I test/reference.py "$OUT/months" 2 && { command -v cargo >/dev/null || { echo "SKIPPED its Rust: no cargo"; return 0; }; } && (cd rust && cargo test --release --quiet); }
t_access() { cd "$COPY/seal" && node test.mjs && cd "$COPY/core" && npm run --silent test:holder; }
t_stealth() { cd "$COPY/stealth" && (cd test/contracts && forge build >/dev/null) && npx tsx test/erc5564.ts && npx tsx test/umbra.ts && npx tsx test/fluidkey.ts; }
t_zama() { cd "$COPY/zama" && npx hardhat test && hardhat . && npx hardhat run --network localhost test/conformance.ts && conform; }
t_eerc() { need EERC; (cd "$COPY/eerc" && npx tsx test/proof.ts && npx tsx test/read.ts) && cp "$COPY/eerc/test/scenario/month-scenario.ts" "$EERC/scripts/" && hardhat "$EERC" && (cd "$EERC" && npx hardhat run scripts/month-scenario.ts --network localhost) && EERC_SCENARIO="$EERC/scenario.json" cases eerc; }
t_fhenix() { need FHENIX; cp "$COPY"/fhenix/test/scenario/{month,observer}-scenario.ts "$FHENIX/scripts/" && hardhat "$FHENIX" --network hardhat &&
    (cd "$FHENIX" && npx hardhat run scripts/month-scenario.ts --network localhost && npx hardhat run scripts/observer-scenario.ts --network localhost) && SHARING="$FHENIX/scenario.json" OBSERVER="$FHENIX/scenario-observer.json" cases fhenix; }
t_railgun() { need RAILGUN; hardhat "$RAILGUN" && (cd "$RAILGUN" && npx hardhat deploy:test --network localhost) && (cd "$COPY/railgun" && npx tsx test/scenario.ts) && SCENARIO="$OUT/scenario.json" cases railgun; }
t_aztec() { need AZTEC; export PATH="$AZTEC/node/bin:$AZTEC/node_modules/.bin:$PATH"; free 8545 && free 8080 || return 1
    start "$OUT/chain.log" "$AZTEC" env HOME="$OUT" aztec start --local-network && until_up 600 curl -sf -m 2 http://127.0.0.1:8080/status &&
    (cd "$COPY/aztec" && npx tsx test/scenario.ts) && SCENARIO="$OUT/scenario-aztec.json" cases aztec; local r=$?; kill $(lsof -nP -iTCP:8545 -iTCP:8080 -sTCP:LISTEN -t) 2>/dev/null; return $r; }     # its own anvil, too
t_canton() { need SPLICE_DARS; printf 'canton.participants.sandbox.ledger-api.auth-services = [{\n  type = unsafe-jwt-hmac-256\n  secret = "local-sandbox-secret-for-hmac-sha256-only-32b"\n}]\n' > "$OUT/auth.conf"
    free 7575 && start "$OUT/chain.log" "$OUT" dpm sandbox --no-tty -c auth.conf --json-api-port 7575 && until_up 240 grep -q "sandbox is ready" "$OUT/chain.log" && cases canton && (cd "$COPY/canton" && npx tsx test/pruned.ts); }
t_tempo() { need TEMPO_BIN; free 8545 || return 1; cd "$COPY/tempo" && bash fresh.sh && cases tempo; local r=$?; bash "$COPY/tempo/local.sh" stop; return $r; }
t_aleo() { need LEO; free 3030 || return 1; cd "$COPY/aleo" && (cd books && cargo build --release --quiet) && bash fresh.sh && python3 -I test/conformance.py && conform; local r=$?; kill $(lsof -nP -iTCP:3030 -sTCP:LISTEN -t) 2>/dev/null; return $r; }
t_solana() { need SOLANA_PROGRAMS; free 8899 && cd "$COPY/solana" && cargo test --release --quiet && cargo build --release --quiet && cargo build --release --quiet --manifest-path test/memo/Cargo.toml && start "$OUT/chain.log" "$OUT" solana-test-validator --ledger ledger --reset --quiet --limit-ledger-size 500000000 \
        --upgradeable-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb "$SOLANA_PROGRAMS/token2022-mainnet.so" none --upgradeable-program recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 "$SOLANA_PROGRAMS/record-mainnet.so" none \
        --deactivate-feature zkdoVwnSFnSLtGJG7irJPEYUpmb4i7sGMGcnN6T9rnC && until_up 120 curl -sf -m 2 http://127.0.0.1:8899/health && python3 -I test/conformance.py && conform && python3 -I test/followed.py && conform conformance-kept.json; }
# on public test networks: each spends a little test money
INCO_SERVERS="0x106af6fe8ec4ef20fd4dc43d284489058d1c0f8b.12.covalidator.basesep.mainnet.inco.org 0x2f857d1c29ca52309ef41ddb33abbe0ab336c00b.12.covalidator.basesep.mainnet.inco.org"     # its decryption service
t_inco() { need MNEMONIC_FILE STEALTH_OUT; (cd "$COPY/inco" && npx tsx test/scenario.ts) && SCENARIO="$OUT/scenario-inco.json" cases inco $INCO_SERVERS; }
t_coti() { need MNEMONIC_FILE COTI_ARTIFACTS; (cd "$COPY/coti" && npx tsx test/scenario.ts) && SCENARIO="$OUT/scenario-coti.json" cases coti; }
t_hinkal() { need MNEMONIC_FILE; (cd "$COPY/hinkal" && npx tsx test/notes.ts && npx tsx test/scenario.ts) && SCENARIO="$OUT/scenario-hinkal.json" cases hinkal; }
t_stellar() { need OZ CFG; (cd "$COPY/stellar" && VECTORS="$OZ/packages/confidential/circuits/lib/testdata" npx tsx test/crypto.ts && npx tsx test/two.ts && npx tsx test/proof.ts) && cases stellar; }       # after its scenario and rotation, which run once a deployment
t_magicblock() { need MAGICBLOCK_KEYS; cd "$COPY/magicblock" && rm -rf .keys && cp -R "$MAGICBLOCK_KEYS" .keys && npx tsx test/books.ts && npx tsx test/live.ts && conform conformance-case.json devnet-tee.magicblock.app; local r=$?; REVOKE=1 npx tsx test/live.ts; return $r; }

# Helius's indexer is the protocol's own service: the case names it env:HELIUS_DEVNET, so its host is allowed by name
t_rings() { need RINGS_KEYS; [ -n "${HELIUS_DEVNET:-}" ] || { echo "SKIPPED: set HELIUS_DEVNET"; exit 77; }; cd "$COPY/rings" && npx tsx test/offline.ts && rm -rf .keys && cp -R "$RINGS_KEYS" .keys && npx tsx test/scenario.ts && cases rings devnet.helius-rpc.com; }
t_aptos() { cd "$COPY/aptos" && rm -rf .keys && npx tsx test/setup.ts && npx tsx test/scenario.ts && npx tsx test/gaps.ts && cases aptos; }   # new accounts each run: APT is the one asset
t_liquid() { need LIQUID_KEYS; cd "$COPY/liquid" && rm -rf .keys && cp -R "$LIQUID_KEYS" .keys && npx tsx test/setup.ts && npx tsx test/scenario.ts && npx tsx test/several.ts && cases liquid; }
t_bubble() { need BUBBLE MNEMONIC_FILE; cp "$COPY/bubble/test/scenario/month-scenario.ts" "$BUBBLE/scripts/" && (cd "$BUBBLE" && MNEMONIC="$(cat "$MNEMONIC_FILE")" SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com SCENARIO="$OUT/scenario-bubble.json" npx hardhat run scripts/month-scenario.ts --network sepolia) && SCENARIO="$OUT/scenario-bubble.json" cases bubble proxy.testnet.bubble.sodalabs.xyz && (cd "$COPY/bubble" && SCENARIO="$OUT/scenario-bubble.json" npx tsx test/gaps.ts "$OUT/conformance-case.json"); }
t_fairblock() { need MNEMONIC_FILE; cd "$COPY/fairblock" && export SCENARIO="$OUT/fairblock/scenario.json" && mkdir -p -m 700 "$OUT/fairblock" && npx tsx test/scenario.ts && cases fairblock; }

failed=0; summary=""
for t in ${@:-$LOCAL}; do
    declare -F "t_$t" >/dev/null || { echo "no tests called $t (there are: $LOCAL $PUBLIC)"; exit 2; }
    export OUT="$WORK/$t"; mkdir -p "$OUT"; echo "=== $t ($OUT/test.log)"
    (trap stop EXIT; types "$t" && "t_$t") > "$OUT/test.log" 2>&1; r=$?
    if [ $r = 0 ]; then line="passed   $(grep -E '[0-9]+ (of [0-9]+ cases )?pass(ed|ing)' "$OUT/test.log" | sed 's/^ *//' | paste -sd ';' - | cut -c1-110)"
    elif [ $r = 77 ]; then line="$(tail -1 "$OUT/test.log")"
    else line="FAILED   (exit $r) $(grep -E '^FAIL|rror' "$OUT/test.log" | tail -1 | cut -c1-110)"; failed=1; fi
    summary="$summary$(printf '%-11s%s' "$t" "$line")"$'\n'
done
echo; printf '%s' "$summary"
exit $failed
}
