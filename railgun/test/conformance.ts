/* The shared test's cases for the Railgun adapter (spec/adapter.md), from the local scenario (test/scenario.ts) on a
   Hardhat node with Railgun's own contracts (see README.md):
     OUT=<scratch dir> npx tsx test/scenario.ts
     SCENARIO=<scratch dir>/scenario.json OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   The company shields 600 and 400 in one transaction (Railgun keeps 0.25%: 2.5), pays the vendor 250, is paid 50, and unshields 100 (0.25 of it
   to Railgun). Writes each viewing key to its own file in OUT, readable by this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rawUnits, units } from "../../core/spec.js";
import { followed } from "../../core/test/followed.js";
import { poolLogs } from "../src/read.js";
import { NetworkName } from "../src/engine.js";

const s = JSON.parse(readFileSync(process.env.SCENARIO!, "utf8"));
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const key = (who: string, k: string) => { const p = join(OUT, `railgun-${who}.vk`); writeFileSync(p, k, { mode: 0o600 }); return p; };
const keys = { company: key("company", s.viewingKey), vendor: key("vendor", s.vendorViewingKey) };
const net = "railgun:31337", asset = `${net}/erc20:${s.token}`;
const fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
const day = new Date().toISOString().slice(0, 10);
const request = (id: string, account: string, material: string) => ({
    version: "read-request/0", action: "read", material, period: { from: `${day}T00:00:00Z`, until: new Date(Date.now() + 3600_000).toISOString().slice(0, 19) + "Z" },
    endpoints: [s.rpc], settings: {}, state: join(OUT, "state"),
    grant: { version: "read-grant/0", id: `urn:uuid:railgun-${id}`, family: "view", method: "railgun-viewing-key", account: `${net}:${account}`, assets: [asset],
        material: { kind: "the wallet's shareable viewing key", fingerprint: fp(material), held_by: "the test" },
        from: `${day}T00:00:00Z`, revocable: "none", issued_by: `${net}:${account}`, issued_at: `${day}T00:00:00Z` },
});
const x = (n: string) => units(rawUnits(n, 18), 18);     // the test dollar has 18 decimals
const cases = [
    { name: "the company's month, by its viewing key", request: request("company", s.company, keys.company),
      expect: { movements: [["public to private", x("600")], ["fee", x("-1.5")], ["public to private", x("400")], ["fee", x("-1")], ["paid", x("-250")], ["received", x("50")], ["private to public", x("-99.75")], ["fee", x("-0.25")]], references: ["", "", "", "", "invoice 1041", "refund", "", ""],
          closing: x("697.5") } },
    { name: "the vendor's month, by its viewing key", request: request("vendor", s.vendor, keys.vendor),
      expect: { movements: [["received", x("250")], ["paid", x("-50")]], references: ["invoice 1041", "refund"], closing: x("200") } },
    { name: "the vendor's viewing key, under the company's grant", request: request("vendor-on-company", s.company, keys.vendor), expect: { error: "material-refused" } },
];
// the pool's logs, kept before any read, once they are some minutes old: the reads below begin from them
const rpc = async (method: string, params: unknown[]) => (await (await fetch(s.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
await rpc("evm_increaseTime", [600]); await rpc("evm_mine", []);
await followed({ method: "railgun-viewing-key", network: net, endpoints: [s.rpc] }, join(OUT, "state"),
    async through => (await rpc("eth_getLogs", [{ address: poolLogs(NetworkName.Hardhat).contract, fromBlock: "0x0", toBlock: "0x" + through.toString(16) }])).length);
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "railgun", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
process.exit(0);             // the engine, loaded for the pool's address, keeps the process open
