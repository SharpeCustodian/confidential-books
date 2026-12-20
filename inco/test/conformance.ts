/* The shared test's cases for the Inco adapter (spec/adapter.md), from the Base Sepolia scenario (test/scenario.ts):
     MNEMONIC_FILE=<file> STEALTH_OUT=<stealth/test/contracts/out> OUT=<scratch dir> npx tsx test/scenario.ts
     SCENARIO=<scratch dir>/scenario-inco.json OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Writes each reader's material (its test key and the voucher it holds) to its own file in OUT, readable by this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const s = JSON.parse(readFileSync(process.env.SCENARIO!, "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const material = (name: string, value: unknown) => { const p = join(OUT, `${name}.json`); writeFileSync(p, JSON.stringify(value), { mode: 0o600 }); return p; };
const m = {
    reader1: material("inco-reader1", { key: s.readerKey, voucher: s.voucher }),
    reader2: material("inco-reader2", { key: s.reader2Key, voucher: s.voucher2 }),
    broken: material("inco-broken", { key: s.readerKey, voucher: { ...s.voucher, voucher: {} } }),
    // alice's voucher with its verifier swapped for another: a voucher through any other verifier would open more
    otherVerifier: material("inco-other-verifier", { key: s.readerKey, voucher: { ...s.voucher, voucher: { ...s.voucher.voucher, verifyingContract: "0x0000000000000000000000000000000000000001" } } }),
};
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const net = "eip155:84532", fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
const request = (id: string, account: string, reader: string, file: string) => ({
    version: "read-request/0", action: "read", material: file, period: { from: iso(s.start), until: iso(s.end + 3600) },
    endpoints: [s.rpc, "https://base-sepolia-rpc.publicnode.com"], settings: {},
    grant: { version: "read-grant/0", id: `urn:uuid:inco-${id}`, family: "decrypt", method: "inco-ctoken-session", account: `${net}:${account}`,
        assets: [`${net}/erc7984:${s.cToken}`], reader: `${net}:${reader}`,
        material: { kind: "the reader's key and the owner's session voucher", fingerprint: fp(file), held_by: "the test" },
        from: iso(s.start), revocable: "network", issued_by: `${net}:${account}`, issued_at: iso(s.start) },
});
const cases = [
    { name: "alice's month, through the voucher she granted reader 1", request: request("alice", s.alice, s.reader, m.reader1),
      expect: { movements: [["public to private", "1000.000000"], ["paid", "-250.000000"], ["received", "50.000000"], ["private to public", "-100.000000"]], closing: "700.000000" } },
    { name: "bob's account, through the voucher he granted reader 2 and then revoked", request: request("bob-revoked", s.bob, s.reader2, m.reader2), expect: { error: "access-refused" } },
    { name: "reader 1's key and voucher, under a grant to reader 2", request: request("swapped-reader", s.alice, s.reader2, m.reader1), expect: { error: "material-refused" } },
    { name: "alice's voucher, under a grant on bob's account", request: request("other-account", s.bob, s.reader, m.reader1), expect: { error: "material-refused" } },
    { name: "a voucher with nothing in it", request: request("broken", s.alice, s.reader, m.broken), expect: { error: "material-refused" } },
    { name: "a voucher through another verifier", request: request("other-verifier", s.alice, s.reader, m.otherVerifier), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "inco", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
