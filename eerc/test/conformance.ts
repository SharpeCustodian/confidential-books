/* The shared test's cases for the eERC adapter (spec/adapter.md), from the scenario (test/scenario/month-scenario.ts,
   run inside a checkout of eERC: see README.md):
     EERC_SCENARIO=<checkout>/scenario.json OUT=<scratch folder> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch folder>/conformance-case.json
   Writes each key to its own file in OUT, readable by this user only. */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { followed } from "../../core/test/followed.js";

const s = JSON.parse(readFileSync(process.env.EERC_SCENARIO ?? "scenario.json", "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
mkdirSync(OUT, { recursive: true, mode: 0o700 });
const key: Record<string, string> = {};
for (const [who, k] of Object.entries(s.keys as Record<string, string>)) { key[who] = join(OUT, `${who}.key`); writeFileSync(key[who], k, { mode: 0o600 }); }

const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const net = `eip155:${s.chainId}`, asset = `${net}/eerc:${s.eerc}/${s.underlying}`;
const fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
const until = s.end + 3600;
function request(id: string, method: "eerc-owner-key" | "eerc-auditor-key", material: string, account?: string, from = s.start, to = until) {
    const auditor = method === "eerc-auditor-key";
    return {
        version: "read-request/0", action: "read", material, period: { from: iso(from), until: iso(to) }, endpoints: [s.rpc], settings: {}, state: join(OUT, "state"),
        grant: { version: "read-grant/0", id: `urn:uuid:eerc-${id}`, family: "decrypt", method, ...(account ? { account: `${net}:${account}` } : {}), assets: [asset],
            material: { kind: auditor ? "the token's auditor BabyJubJub key" : "the account's BabyJubJub key", fingerprint: fp(material), held_by: "the test" },
            from: iso(s.start), revocable: auditor ? "forward" : "none", issued_by: `${net}:${auditor ? s.auditor1 : account}`, issued_at: iso(s.start) },
    };
}
const alice = [["public to private", "600.12"], ["public to private", "400.00"], ["paid", "-250.00"], ["received", "50.00"], ["private to public", "-100.00"]];
const before = [["public to private", "600.12"], ["public to private", "400.00"], ["paid", "-250.00"], ["received", "250.00"], ["paid", "-50.00"],
    ["received", "50.00"], ["private to public", "-100.00"]];
const after = [["paid", "-30.00"], ["received", "30.00"]];
const cases = [
    { name: "alice's month, by her own key", request: request("alice", "eerc-owner-key", key.alice, s.alice),
      expect: { movements: [...alice, ["paid", "-30.00"]], closing: "670.12" } },
    { name: "bob's month, by his own key", request: request("bob", "eerc-owner-key", key.bob, s.bob),
      expect: { movements: [["received", "250.00"], ["paid", "-50.00"], ["received", "30.00"]], closing: "230.00" } },
    { name: "bob's key, under alice's grant", request: request("bob-on-alice", "eerc-owner-key", key.bob, s.alice), expect: { error: "material-refused" } },
    { name: "the auditor's key, under alice's own grant", request: request("auditor-as-owner", "eerc-owner-key", key.auditor1, s.alice), expect: { error: "material-refused" } },
    { name: "auditor 1, every account, through its replacement: stopped there", request: request("a1-all", "eerc-auditor-key", key.auditor1),
      expect: { movements: before, problems: 1 } },
    { name: "auditor 1, alice's account, before its replacement", request: request("a1-alice", "eerc-auditor-key", key.auditor1, s.alice, s.start, s.rotated),
      expect: { movements: alice, closing: "700.12" } },
    { name: "auditor 1, from its replacement: none of what came after", request: request("a1-after", "eerc-auditor-key", key.auditor1, undefined, s.rotated),
      expect: { movements: [], problems: 1 } },
    { name: "auditor 2, every account, from when it was named", request: request("a2-after", "eerc-auditor-key", key.auditor2, undefined, s.rotated),
      expect: { movements: after } },
    { name: "auditor 2, from before it was named: begins after the last payment it cannot read", request: request("a2-all", "eerc-auditor-key", key.auditor2),
      expect: { movements: [["private to public", "-100.00"], ...after], problems: 1 } },
    { name: "a key that was never the token's auditor", request: request("never", "eerc-auditor-key", key.never), expect: { error: "material-refused" } },
    { name: "alice's own key, under an auditor's grant", request: request("alice-as-auditor", "eerc-auditor-key", key.alice), expect: { error: "material-refused" } },
];
// the token's events, kept before any read, once they are some minutes old: the auditor's reads below begin from them
for (const [method, params] of [["evm_increaseTime", [600]], ["evm_mine", []]]) await fetch(s.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
await followed({ method: "eerc-auditor-key", network: net, asset, endpoints: [s.rpc] }, join(OUT, "state"), async through => {
    const r = await fetch(s.rpc, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [{ address: s.eerc, fromBlock: "0x0", toBlock: "0x" + through.toString(16) }] }) });
    return (await r.json()).result.length;
});
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "eerc", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
