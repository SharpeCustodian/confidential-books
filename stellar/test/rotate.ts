/* After the scenario (test/scenario.ts), on Stellar TESTNET: the auditor registry rotates auditor 0 to a second key,
   then Bob pays Alice 10 with a proof made against the new key. The first key reads up to the rotation and none of what
   came after; the new key holds what came after. Then Alice merges what she was paid and pays Bob 15, which shows the new
   key her balance, and Bob pays her 5. Both wallets are resumed from their own books (their viewing keys' replay).
   ONLY=after runs that last part alone, where the registry was rotated by an earlier run (a whole run makes a new second
   key). Writes $CFG/rotation.json.   OZ=<checkout> CFG=<scratch config dir> npx tsx test/rotate.ts */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rpc } from "@stellar/stellar-sdk";
import { CFG, Wallet, addressToField, invoke } from "./wallet.js";
import { H, mul } from "../src/crypto.js";
import { readStellar } from "../src/read.js";

const RPC = "https://soroban-testnet.stellar.org";
const dep = JSON.parse(readFileSync(`${CFG}/deployment.json`, "utf8")), s = JSON.parse(readFileSync(`${CFG}/scenario.json`, "utf8"));
const keys = JSON.parse(readFileSync(`${CFG}/wallet-keys.json`, "utf8"));
const log = (m: string) => console.log(new Date().toISOString().slice(11, 19), m);

const U = 10_000_000n, server = new rpc.Server(RPC), out = `${CFG}/rotation.json`;

// a wallet resumed: its keys from the scenario, its openings from its own books
async function resume(name: "alice" | "bob", auditorKey: ReturnType<typeof mul>): Promise<Wallet> {
    const w = new Wallet(name, dep[name], dep.token, addressToField(dep.token), auditorKey);
    w.sk = BigInt(keys[name].sk); w.vk = BigInt(keys[name].vk); w.Y = mul(H, w.sk); w.PVK = mul(H, w.vk);
    const { spend, receive } = await readStellar({ grant: { id: "urn:uuid:resume", family: "decrypt" } as never, rpc: RPC, network: "testnet", token: dep.token, account: dep[name],
        viewingKey: w.vk, fromLedger: s.fromLedger, fromTime: "", decimals: 7 });
    return Object.assign(w, { vs: spend!.v, rs: spend!.r, vr: receive!.v, rr: receive!.r });
}

if (process.env.ONLY !== "after") {
    execFileSync("npx", ["--no-install", "tsx", "test/auditor-key.ts", CFG, "auditor2"], { stdio: "inherit" });
    invoke("auditor", "admin", "rotate_key", ["--auditor_id", "0", "--new_point", readFileSync(`${CFG}/auditor2.pub`, "utf8").trim(), "--operator", "admin"]);
    writeFileSync(out, JSON.stringify({ rotatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), newKeyFile: `${CFG}/auditor2.sk` }, null, 2));
    log("auditor 0 rotated to the second key");
}
const newKey = mul(H, BigInt(readFileSync(`${CFG}/auditor2.sk`, "utf8").trim())), [alice, bob] = [await resume("alice", newKey), await resume("bob", newKey)];
log(`resumed: alice ${alice.vs / U} + ${alice.vr / U} unmerged, bob ${bob.vs / U} + ${bob.vr / U}`);
if (process.env.ONLY !== "after") { bob.transfer(alice, 10n * U); log("bob paid alice 10 (proof against the new auditor key)"); }
alice.merge(); log("alice merged");
alice.transfer(bob, 15n * U); log("alice paid bob 15 (proof)");
bob.transfer(alice, 5n * U); log("bob paid alice 5, left unmerged (proof)");
writeFileSync(out, JSON.stringify({ ...JSON.parse(readFileSync(out, "utf8")), toLedger: (await server.getLatestLedger()).sequence }, null, 2));
log("rotation written");
