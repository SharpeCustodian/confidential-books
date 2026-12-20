/* The shared test's cases for the Aztec adapter (spec/adapter.md), from the scenario on Aztec's local network
   (test/scenario.ts). Run everything on Node 26, the front door included (the adapter requires it):
     OUT=<scratch dir> npx tsx test/scenario.ts
     SCENARIO=<scratch dir>/scenario-aztec.json OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Alice was minted 1,000 privately, paid Bob 250, was paid 50 and moved 100 to her public balance. The network is named
   by the node (aztec:<rollup version>). Writes Alice's privacy keys to OUT, readable by this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const s = JSON.parse(readFileSync(process.env.SCENARIO!, "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const keys = join(OUT, "aztec-alice.keys.json");
writeFileSync(keys, JSON.stringify({ keys: s.keys, publicKeys: s.publicKeys, partialAddress: s.partialAddress }), { mode: 0o600 });
const info = await (await fetch(s.node, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_getNodeInfo", params: [] }) })).json();
const net = `aztec:${info.result.rollupVersion}`;
const fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
// the local network keeps its own clock: a period of the whole month, to a day ahead, holds the scenario whatever its offset
const month = new Date().toISOString().slice(0, 8) + "01T00:00:00Z", until = new Date(Date.now() + 86_400_000).toISOString().slice(0, 19) + "Z";
const request = (id: string, account: string) => ({
    version: "read-request/0", action: "read", material: keys, period: { from: month, until }, endpoints: [s.node], settings: {},
    grant: { version: "read-grant/0", id: `urn:uuid:aztec-${id}`, family: "view", method: "aztec-privacy-keys", account: `${net}:${account}`, assets: [`${net}/token:${s.token}`],
        material: { kind: "the account's privacy keys: Aztec's export without the signing key", fingerprint: fp(keys), held_by: "the test" },
        from: month, revocable: "none", issued_by: `${net}:${account}`, issued_at: month },
});
const cases = [
    { name: "alice's month, by her privacy keys", request: request("alice", s.alice),
      expect: { movements: [["received", "1000.000000"], ["paid", "-250.000000"], ["received", "50.000000"], ["private to public", "-100.000000"]], closing: "700.000000" } },
    { name: "alice's keys, under a grant on bob's account", request: request("alice-as-bob", s.bob), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "aztec", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out} (${net})`);
