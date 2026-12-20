/* The shared test's cases for this adapter, made live on Solana devnet and MagicBlock's devnet private network (test
   tokens only). A watched network can only be tested by watching: this script names the reader if it is not named yet
   (one Solana transaction, paid by alice), runs a real `cbooks watch` for 75 seconds, makes two private payments while
   it runs (free inside the private network), and writes the cases from the journal the watch kept:
     OUT=<scratch folder> npx tsx test/live.ts          then   npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json
   With REVOKE=1 it instead removes the reader (after the test), so the account is left as it was found.
   Needs .keys/magicblock-keys.json and .keys/state.json (test/setup.ts). */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { isReader, permissionUpdate } from "../src/grant.js";
import { PRIVATE_NETWORK, Session, privateBalance } from "../src/read.js";
import { pay } from "./scenario.js";

const OUT = process.env.OUT!, RPC = "https://api.devnet.solana.com";
const keys = JSON.parse(readFileSync(".keys/magicblock-keys.json", "utf8")), mint = new PublicKey(JSON.parse(readFileSync(".keys/state.json", "utf8")).mint);
const [alice, bob, reader] = ["alice", "bob", "reader"].map(n => Keypair.fromSecretKey(Uint8Array.from(keys[n])));
const base = new Connection(RPC, "confirmed"), network = `solana:${(await base.getGenesisHash()).slice(0, 32)}`;
const log = (m: string) => console.log(new Date().toISOString().slice(11, 19), m);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const update = async (mode: "grant" | "revoke") => {
    const tx = await permissionUpdate(base, alice.publicKey, mint, reader.publicKey, mode);
    tx.sign(alice);
    await base.confirmTransaction(await base.sendRawTransaction(tx.serialize()), "confirmed");
};

if (process.env.REVOKE) {
    if (await isReader(base, alice.publicKey, mint, reader.publicKey)) { await update("revoke"); log("the reader is removed"); }
    process.exit(0);
}
mkdirSync(OUT, { recursive: true, mode: 0o700 });
if (!(await isReader(base, alice.publicKey, mint, reader.publicKey))) {
    await update("grant");
    log("alice names the reader; waiting for the private network to follow");
    const s = new Session(PRIVATE_NETWORK.devnet, reader), ata = getAssociatedTokenAddressSync(mint, alice.publicKey);
    for (let i = 0; i < 90 && !(await privateBalance(await s.connection(), ata).catch(() => null)); i++) await sleep(1000);
}

// the grant and the material: the reader's own keypair, and Bob's (for the refusals)
const file = (name: string, text: string) => { const f = join(OUT, name); writeFileSync(f, text, { mode: 0o600 }); return f; };
const readerKey = file("reader.json", JSON.stringify(Array.from(reader.secretKey))), bobKey = file("bob.json", JSON.stringify(Array.from(bob.secretKey)));
const fp = (f: string) => "sha256:" + createHash("sha256").update(readFileSync(f)).digest("hex");
const grant = (readerPk: PublicKey, material: string, id: string) => ({ version: "read-grant/0", id: `urn:uuid:magicblock-${id}`, family: "observer",
    method: "magicblock-permission-member", account: `${network}:${alice.publicKey.toBase58()}`, assets: [`${network}/token:${mint.toBase58()}`],
    reader: `${network}:${readerPk.toBase58()}`, material: { kind: "the reader's Solana keypair", fingerprint: fp(material), held_by: "the test" },
    from: "2026-12-18T00:00:00Z", revocable: "network", issued_by: `${network}:${alice.publicKey.toBase58()}`, issued_at: "2026-12-18T00:00:00Z" });
const g = file("grant.json", JSON.stringify(grant(reader.publicKey, readerKey, "reader")));

// a real watch through the front door, which stops itself after 75 seconds
const state = join(OUT, "state");
const until = new Date(Date.now() + 75_000).toISOString();
const watch = spawn("npx", ["--no-install", "tsx", "../core/cbooks.ts", "watch", "--grant", g, "--material", readerKey, "--endpoint", RPC, "--state", state,
    "--set", `watch_until=${until}`], { stdio: ["ignore", "inherit", "inherit"] });
const done = new Promise<number | null>(r => watch.on("close", r));
for (let i = 0; i < 60 && !(readdirSync(OUT).includes("state") && readdirSync(state).some(f => f.endsWith(".json"))); i++) await sleep(1000);
await sleep(3000);
log("watch running; alice pays bob 2"); await pay(alice, bob, mint.toBase58(), 2_000_000n); await sleep(5000);
log("bob pays alice 1"); await pay(bob, alice, mint.toBase58(), 1_000_000n);
log(`waiting for the watch to stop itself at ${until}`);
const code = await done;
if (code !== 0) throw new Error(`the watch exited with ${code}`);

const journal = JSON.parse(readFileSync(join(state, readdirSync(state).filter(f => f.endsWith(".json")).sort().at(-1)!), "utf8"));
log(`journal: ${journal.steps.length} steps, ended ${journal.ended?.time} (${journal.ended?.why})`);
const req = (grantObj: object, material: string, from: string, until: string) => ({ version: "read-request/0", action: "read", grant: grantObj, material,
    period: { from, until }, endpoints: [RPC], settings: {}, state });
const units = (n: bigint) => `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0")}`;
const closing = (BigInt(journal.steps.at(-1)?.after ?? journal.started.amount)), between = journal.steps[1].time;
const cases = [
    { name: "the watched stretch: a payment out and one in, each read once (the network hides the other side)",
      request: req(grant(reader.publicKey, readerKey, "reader"), readerKey, journal.started.time, journal.ended.time),
      expect: { movements: [["paid", "-2.000000"], ["received", "1.000000"]], closing: units(closing) } },
    { name: "a period that ends while the watch goes on: what came before its end", request: req(grant(reader.publicKey, readerKey, "reader"), readerKey, journal.started.time, between),
      expect: { movements: [["paid", "-2.000000"]], closing: units(BigInt(journal.steps[0].after)) } },
    { name: "the period after it, from what was held then", request: req(grant(reader.publicKey, readerKey, "reader"), readerKey, between, journal.ended.time),
      expect: { movements: [["received", "1.000000"]], closing: units(closing) } },
    { name: "Bob's key, offered as the reader's", request: req(grant(reader.publicKey, bobKey, "bob-key"), bobKey, journal.started.time, journal.ended.time),
      expect: { error: "material-refused" } },
    { name: "a reader the account never named", request: req(grant(bob.publicKey, bobKey, "bob-reader"), bobKey, journal.started.time, journal.ended.time),
      expect: { error: "access-refused" } },
    { name: "a period nobody watched", request: req(grant(reader.publicKey, readerKey, "reader"), readerKey, "2026-12-17T00:00:00Z", "2026-12-18T00:00:00Z"),
      expect: { error: "period-unavailable" } },
];
writeFileSync(join(OUT, "conformance-case.json"), JSON.stringify({ version: "conformance-case/0", adapter: "magicblock", cases }, null, 2) + "\n");
log(`${cases.length} cases written: ${join(OUT, "conformance-case.json")}`);
process.exit(0);
