/* The shared test's cases for the Hinkal adapter (spec/adapter.md), from the Arc testnet scenario (test/scenario.ts):
     MNEMONIC_FILE=<file> OUT=<scratch dir> npx tsx test/scenario.ts
     MNEMONIC_FILE=<file> SCENARIO=<scratch dir>/scenario-hinkal.json OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json --timeout 120
   The accounts sign their grants' statements here. The relayers' fees vary: the expected ones are read here from the
   public token transfers out of Hinkal in the scenario's own transactions, not from the reader. The reads share a state
   folder, so the pool's public history is fetched once. Writes each nullifying key to its own file in OUT, readable by
   this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HDNodeWallet, JsonRpcProvider, Mnemonic, getAddress, id, parseUnits } from "ethers";
import { statementText, units, type Grant } from "../../core/spec.js";
import { poolOf } from "../src/read.js";

const s = JSON.parse(readFileSync(process.env.SCENARIO!, "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const phrase = Mnemonic.fromPhrase(readFileSync(process.env.MNEMONIC_FILE!, "utf8").trim());
const [alice, bob] = [["alice", 0, s.nullifyingKey], ["bob", 1, s.bobNullifyingKey]].map(([name, i, key]) => {
    const file = join(OUT, `hinkal-${name}.key`);
    writeFileSync(file, key, { mode: 0o600 });
    const wallet = HDNodeWallet.fromMnemonic(phrase, `m/44'/60'/0'/0/${i}`);
    return { wallet, address: getAddress(wallet.address), file, fingerprint: "sha256:" + createHash("sha256").update(key).digest("hex") };
});
const provider = new JsonRpcProvider(s.rpc, s.chainId, { staticNetwork: true }), pool = poolOf(s.chainId), u = (x: bigint) => units(x, 6);

// what left the pool in a transaction, in the order logged: to the relayer who sent it (its fee), to the account, to others
async function outflows(tx: string, account: string): Promise<[string, string][]> {
    const rc = (await provider.getTransactionReceipt(tx))!, at = (topic: string) => getAddress("0x" + topic.slice(26));
    return rc.logs.filter(l => getAddress(l.address) === getAddress(s.token) && l.topics[0] === id("Transfer(address,address,uint256)") && at(l.topics[1]) === pool)
        .map(l => [at(l.topics[2]) === account ? "private to public" : at(l.topics[2]) === rc.from ? "fee" : "paid", u(-BigInt(l.data))]);
}
const t = s.transactions, a = (name: string, sign = 1n) => u(sign * parseUnits(s.amounts[name], 6));
const aliceMonth = [["public to private", a("shielded")], ["public to private", a("unproved")], ...await outflows(t.alicePaysBob, alice.address), ["paid", a("aliceToBob", -1n)], ["received", a("bobToAlice")],
    ...await outflows(t.aliceWithdraws, alice.address), ...await outflows(t.alicePaysVendor, alice.address)];
const bobMonth = [["received", a("aliceToBob")], ...await outflows(t.bobPaysAlice, bob.address), ["paid", a("bobToAlice", -1n)], ...await outflows(t.bobPaysAlicePublicly, bob.address)];

const iso = (at: number) => new Date(at * 1000).toISOString().slice(0, 19) + "Z", net = `eip155:${s.chainId}`;
type Person = typeof alice;
async function request(name: string, account: Person, key: Person, signer: Person, statement?: string) {
    const grant: Grant = { version: "read-grant/0", id: `urn:uuid:hinkal-${name}`, family: "view", method: "hinkal-nullifying-key", account: `${net}:${account.address}`,
        assets: [`${net}/hinkal:${pool}/${getAddress(s.token)}`], material: { kind: "the account's exported nullifying key: it reads, and cannot spend", fingerprint: key.fingerprint, held_by: "the test" },
        from: "2026-07-31T00:00:00Z", revocable: "none", issued_by: `${net}:${account.address}`, issued_at: iso(s.start) };
    return { version: "read-request/0", action: "read", material: key.file, period: { from: iso(s.start), until: iso(s.end + 1) }, endpoints: [s.rpc, "https://arc-testnet.drpc.org"], settings: {},
        state: join(OUT, "state"), grant: { ...grant, statement: statement ?? await signer.wallet.signMessage(statementText(grant)) } };
}
const mine = await request("alice", alice, alice, alice), lower = await request("alice-lower-case", { ...alice, address: alice.address.toLowerCase() }, alice, alice);
const cases = [
    { name: "alice's month, by her nullifying key", request: mine, expect: { movements: aliceMonth, closing: u(BigInt(s.aliceBalance)) } },
    { name: "bob's month, by his: an account that never deposited", request: await request("bob", bob, bob, bob), expect: { movements: bobMonth, closing: u(BigInt(s.bobBalance)) } },
    { name: "the same account, its address in lower case", request: lower, expect: { movements: aliceMonth, closing: u(BigInt(s.aliceBalance)) } },
    { name: "bob's key under alice's name, though his balance paid her address, with the statement she made for her own key", request: await request("alice", alice, bob, alice, mine.grant.statement), expect: { error: "material-refused" } },
    { name: "bob's key under alice's name, signed by bob", request: await request("bob-as-alice", alice, bob, bob), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "hinkal", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
