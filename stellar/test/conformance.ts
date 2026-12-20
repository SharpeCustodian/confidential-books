/* The shared test's cases for this adapter (spec/adapter.md), from the testnet scenario and the rotation after it:
   writes grants, material files and conformance-case.json into OUT (a scratch folder: it holds test keys), for
     npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json
   CFG=<scratch config dir> OUT=<scratch folder> npx tsx test/conformance.ts */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CFG = process.env.CFG!, OUT = process.env.OUT!;
mkdirSync(OUT, { recursive: true, mode: 0o700 });
const s = JSON.parse(readFileSync(`${CFG}/scenario.json`, "utf8")), rot = JSON.parse(readFileSync(`${CFG}/rotation.json`, "utf8"));
const file = (name: string, text: string) => { const f = join(OUT, name); writeFileSync(f, text + "\n", { mode: 0o600 }); return f; };
const fingerprint = (f: string) => "sha256:" + createHash("sha256").update(readFileSync(f)).digest("hex");
const N = "stellar:testnet", token = `${N}/ctoken:${s.token}`;

const aliceVk = file("alice.vk", s.aliceViewingKey), bobVk = file("bob.vk", s.bobViewingKey);
const audit1 = file("auditor1.sk", readFileSync(s.auditorKeyFile, "utf8").trim()), audit2 = file("auditor2.sk", readFileSync(rot.newKeyFile, "utf8").trim());
const madeUp = file("made-up.sk", "0x" + "1234".repeat(16));
const grant = (method: string, material: string, account: string | null, revocable: string, kind: string) => ({
    version: "read-grant/0", id: `urn:uuid:stellar-${method.split("-").at(-2)}-${account?.slice(0, 6) ?? "all"}-${material.split("/").at(-1)}`, family: "decrypt", method,
    ...(account ? { account: `${N}:${account}` } : {}), assets: [token], material: { kind, fingerprint: fingerprint(material), held_by: "the test" },
    from: "2026-12-18T00:00:00Z", revocable, issued_by: account ? `${N}:${account}` : `${N}:${s.token}`, issued_at: "2026-12-18T00:00:00Z" });
const viewing = (material: string) => grant("stellar-confidential-viewing-key", material, s.alice, "none", "viewing key");
const auditor = (material: string, account: string | null) => grant("stellar-confidential-auditor-key", material, account, "forward", "auditor key");
const req = (g: object, material: string, from: string, until: string) => ({ version: "read-request/0", action: "read", grant: g, material,
    period: { from, until }, endpoints: ["https://soroban-testnet.stellar.org", "https://soroban-rpc.testnet.stellar.gateway.fm"], settings: {} });
const start = "2026-12-18T00:00:00Z", rotated = rot.rotatedAt, end = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");

const alice = [["public to private", "1000.0000000"], ["paid", "-250.0000000"], ["received", "50.0000000"], ["private to public", "-100.0000000"], ["received", "30.0000000"]];
const after = [["received", "10.0000000"], ["paid", "-15.0000000"], ["received", "5.0000000"]];
const cases = [
    { name: "Alice's books by her viewing key, the rotation's payments included", request: req(viewing(aliceVk), aliceVk, start, end),
      expect: { movements: [...alice, ...after], closing: "730.0000000" } },
    { name: "Bob's viewing key, offered under Alice's grant", request: req(viewing(bobVk), bobVk, start, end), expect: { error: "material-refused" } },
    { name: "Alice's books by the auditor key, up to its rotation", request: req(auditor(audit1, s.alice), audit1, start, rotated),
      expect: { movements: alice, closing: "730.0000000" } },
    { name: "every account the auditor key reads, up to its rotation", request: req(auditor(audit1, null), audit1, start, rotated),
      expect: { movements: [["public to private", "1000.0000000"], ["public to private", "100.0000000"], ["paid", "-250.0000000"], ["received", "250.0000000"],
          ["paid", "-50.0000000"], ["received", "50.0000000"], ["private to public", "-100.0000000"], ["paid", "-30.0000000"], ["received", "30.0000000"]] } },
    { name: "after its rotation, the first auditor key reads none of what came", request: req(auditor(audit1, s.alice), audit1, rotated, end),
      expect: { movements: [], problems: 1 } },
    { name: "the second auditor key, from when it was named: Alice's balance worked back from her next payment", request: req(auditor(audit2, s.alice), audit2, rotated, end),
      expect: { movements: after, closing: "730.0000000" } },
    { name: "the same key asked for a month that began before it was named: read from there, and said", request: req(auditor(audit2, s.alice), audit2, start, end),
      expect: { movements: after, closing: "730.0000000", problems: 1 } },
    { name: "every account the second auditor key reads: Bob's balance, which nothing has shown since, not stated", request: req(auditor(audit2, null), audit2, rotated, end),
      expect: { movements: [["paid", "-10.0000000"], ["received", "10.0000000"], ["paid", "-15.0000000"], ["received", "15.0000000"], ["paid", "-5.0000000"], ["received", "5.0000000"]], balances: 1 } },
    { name: "a key the registry never held", request: req(auditor(madeUp, s.alice), madeUp, start, end), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "stellar", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
