#!/usr/bin/env bash
# Prepares Soda Labs' example project for the test month: their wallet folder (github.com/soda-mpc/bubble-app-contracts, MIT),
# installed, with their core library as it is now on GitHub (github.com/soda-mpc/bubble-core-contracts, 0.1.1, Apache-2.0) in
# place of its npm release 0.0.1, which points at an older set of Bubble's contracts than its proxy serves. That library no
# longer has the on-chain burn of anonymous tokens (OPRF): the example token's three calls to it are made to refuse. Nothing
# this reader reads changes: the month never burns an anonymous token.
#   bash test/scenario/prepare.sh <an empty folder>      then BUBBLE=<that folder>/bubble-app-contracts/wallet
set -euo pipefail
cd "$1"
git clone -q --depth 1 https://github.com/soda-mpc/bubble-app-contracts
git clone -q --depth 1 https://github.com/soda-mpc/bubble-core-contracts
cd bubble-app-contracts/wallet
npm install --no-audit --no-fund >/dev/null
npm install --no-save --no-audit --no-fund ../../bubble-core-contracts >/dev/null
python3 -I - <<'PY'
p = "contracts/PrivateERC20Contract256.sol"; s = open(p).read()
assert s.count("MpcCore.oprfBurn(") == 3, "the example token is not the one this was written for"
s = s.replace("MpcCore.oprfBurn(", "_noOnChainBurn(")
i = s.rindex("}")
s = s[:i] + """
    /// The on-chain burn of anonymous tokens is gone from Bubble's current library (it is off-chain now): refused in this build.
    function _noOnChainBurn(gtUint128, gtUint128, gtUint256, uint128) private pure returns (gtUint256) {
        revert("the on-chain burn of anonymous tokens is not in this build");
    }
""" + s[i:]
open(p, "w").write(s)
PY
npx hardhat compile --quiet
echo "ready: BUBBLE=$PWD"
