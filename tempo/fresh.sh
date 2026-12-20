#!/bin/bash
# The whole Tempo proof from nothing: local chain and zone, the operator's setup, the month, an auditor named as a
# reader. About 10 minutes (the zone settles Tempo blocks a minute behind; withdrawals go in 2-minute batches).
#   TEMPO_BIN=<tempo checkout>/target/release bash fresh.sh      (stop the chains afterwards: bash local.sh stop)
set -euo pipefail
cd "$(dirname "$0")"
[ -d node_modules ] || npm ci --silent
# The test accounts: made once (local test keys, each file readable by this user only, never printed), and the names
# file from them (addresses only; the scenario adds the bridge's)
mkdir -p keys runs
node --input-type=module -e "
import fs from 'node:fs'; import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
const names = ['company', 'alice', 'bob', 'carol', 'customer', 'auditor', 'auditor2']
for (const n of names) if (!fs.existsSync('keys/' + n + '.json')) fs.writeFileSync('keys/' + n + '.json', JSON.stringify({ privateKey: generatePrivateKey() }), { mode: 0o600 })
fs.writeFileSync('names.env', names.map(n => 'ACCT_' + n + '=' + privateKeyToAccount(JSON.parse(fs.readFileSync('keys/' + n + '.json')).privateKey).address).join('\n') + '\n')
"
bash local.sh
bash operator.sh
node scenario.mjs
node readers.mjs grant auditor
