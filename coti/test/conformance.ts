/* The shared test's cases for the COTI adapter (spec/adapter.md), from the COTI testnet scenario (test/scenario.ts):
     MNEMONIC_FILE=<file> COTI_ARTIFACTS=<coti-contracts>/artifacts OUT=<scratch dir> npx tsx test/scenario.ts
     SCENARIO=<scratch dir>/scenario-coti.json OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Writes each AES key to its own file in OUT, readable by this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const s = JSON.parse(readFileSync(process.env.SCENARIO!, "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const key: Record<string, string> = {};
for (const who of ["alice", "bob", "reader"]) { key[who] = join(OUT, `coti-${who}.key`); writeFileSync(key[who], s[`${who}Key`], { mode: 0o600 }); }
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const net = `eip155:${s.chainId}`, fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
const until = s.end + 3600;
function request(id: string, method: "coti-aes-key" | "coti-encryption-address", material: string, opts: { account?: string; reader?: string; from?: number; to?: number } = {}) {
    const account = opts.account ?? s.alice;
    return {
        version: "read-request/0", action: "read", material, period: { from: iso(opts.from ?? s.start), until: iso(opts.to ?? until) }, endpoints: [s.rpc], settings: {},
        grant: { version: "read-grant/0", id: `urn:uuid:coti-${id}`, family: "decrypt", method, account: `${net}:${account}`, assets: [`${net}/perc20:${s.token}`],
            ...(method === "coti-encryption-address" ? { reader: `${net}:${opts.reader ?? s.reader}` } : {}),
            material: { kind: method === "coti-aes-key" ? "the account's AES key" : "the reader's own AES key", fingerprint: fp(material), held_by: "the test" },
            from: iso(s.start), revocable: method === "coti-aes-key" ? "none" : "forward", issued_by: `${net}:${account}`, issued_at: iso(s.start) },
    };
}
const month = [["funded", "1000.000000"], ["paid", "-250.000000"], ["received", "50.000000"], ["paid", "-100.000000"]];
const cases = [
    { name: "alice's month by her own key, before she named the reader", request: request("alice", "coti-aes-key", key.alice, { to: s.delegated }),
      expect: { movements: month, closing: "700.000000" } },
    { name: "alice's own key through the month: it stops where she named the reader", request: request("alice-all", "coti-aes-key", key.alice),
      expect: { movements: month, problems: 1 } },
    { name: "alice's own key after she took her address back: the 20 (her balance re-encrypted to her as she did)", request: request("alice-back", "coti-aes-key", key.alice, { from: s.resetAt }),
      expect: { movements: [["received", "20.000000"]], closing: "750.000000" } },
    { name: "bob's key, under alice's grant", request: request("bob-on-alice", "coti-aes-key", key.bob), expect: { error: "material-refused" } },
    { name: "the reader's key, under alice's own-key grant", request: request("reader-as-alice", "coti-aes-key", key.reader, { to: s.delegated }), expect: { error: "material-refused" } },
    { name: "the reader, from when alice named it: the 30, then stopped where she took her address back", request: request("reader", "coti-encryption-address", key.reader, { from: s.delegated }),
      expect: { movements: [["received", "30.000000"]], closing: "730.000000", problems: 1 } },
    { name: "the reader, after alice took her address back: none of what came", request: request("reader-after", "coti-encryption-address", key.reader, { from: s.resetAt }),
      expect: { movements: [], problems: 1 } },
    { name: "alice's own key, under the reader's grant", request: request("alice-as-reader", "coti-encryption-address", key.alice, { from: s.delegated }), expect: { error: "material-refused" } },
    { name: "a reader alice never named", request: request("never", "coti-encryption-address", key.bob, { reader: s.bob, from: s.delegated }), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "coti", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
