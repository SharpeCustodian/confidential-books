/* The test scenario on Stellar TESTNET, after test/testnet-deploy.sh: Alice and Bob register (proofs), deposit 1,000 and
   100, merge; Alice pays Bob 250 (proof); Bob pays Alice 50; Alice merges and withdraws 100 (proof); Bob pays Alice 30,
   which she leaves unmerged. Every amount is hidden on chain except the deposits and the withdrawal.
   Writes $CFG/scenario.json, with Alice's VIEWING key for the reader and where the auditor's key is (kept out of the repository).
     OZ=<checkout> CFG=<scratch config dir> npx tsx test/scenario.ts */
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { rpc } from "@stellar/stellar-sdk";
import { CFG, Wallet, addressToField } from "./wallet.js";
import { H, commit, mul } from "../src/crypto.js";
import { accountRecord } from "../src/read.js";

const RPC = process.env.STELLAR_RPC ?? "https://soroban-testnet.stellar.org";
const dep = JSON.parse(readFileSync(`${CFG}/deployment.json`, "utf8"));
const audKey = mul(H, BigInt(readFileSync(`${CFG}/auditor.sk`, "utf8").trim()));
const addrF = addressToField(dep.token);
const alice = new Wallet("alice", dep.alice, dep.token, addrF, audKey), bob = new Wallet("bob", dep.bob, dep.token, addrF, audKey);
// the test keys are kept from the start, so a failed step never strands an account (register is single-use)
writeFileSync(`${CFG}/wallet-keys.json`, JSON.stringify({ alice: { sk: "0x" + alice.sk.toString(16), vk: "0x" + alice.vk.toString(16) }, bob: { sk: "0x" + bob.sk.toString(16), vk: "0x" + bob.vk.toString(16) } }));
const server = new rpc.Server(RPC);
const fromLedger = (await server.getLatestLedger()).sequence;
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const U = 10_000_000n;   // the underlying's 7 decimals

alice.register(); log("alice registered (proof verified on chain)");
bob.register(); log("bob registered");
alice.deposit(1000n * U); bob.deposit(100n * U); log("deposits 1,000 and 100");
alice.merge(); bob.merge(); log("both merged");
alice.transfer(bob, 250n * U); log("alice paid bob 250 (proof)");
bob.transfer(alice, 50n * U); log("bob paid alice 50 (proof)");
alice.merge(); log("alice merged");
alice.withdraw(100n * U); log("alice withdrew 100 (proof)");
bob.transfer(alice, 30n * U); log("bob paid alice 30, left unmerged");

// the wallets' openings agree with the chain
for (const w of [alice, bob]) {
    const r = await accountRecord(server, dep.token, w.address);
    assert.ok(r.spend.equals(commit(w.vs, w.rs)) && r.receive.equals(commit(w.vr, w.rr)), `${w.name}'s commitments`);
}
log("both wallets' openings match the commitments on chain");
writeFileSync(`${CFG}/scenario.json`, JSON.stringify({ rpc: RPC, token: dep.token, underlying: dep.underlying, alice: dep.alice, bob: dep.bob, fromLedger,
    toLedger: (await server.getLatestLedger()).sequence, aliceViewingKey: "0x" + alice.vk.toString(16), bobViewingKey: "0x" + bob.vk.toString(16),
    auditorKeyFile: `${CFG}/auditor.sk` }, null, 2));
log("scenario written");
