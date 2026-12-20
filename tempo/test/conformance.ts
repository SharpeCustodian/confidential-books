/* The shared test's cases for this adapter (spec/adapter.md), after fresh.sh: the local Tempo chain and zone running, the
   month made, the auditor named a reader of the company's zone account. This names a second reader and removes it again,
   then writes the cases into OUT (scratch: it holds copies of test keys), for
     npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json
   The month, from the scenario: a deposit of 100,000 from the public account; payments of 2,500, 3,100.50, 1,875.25 and
   400; 1,234.56 from a customer; a withdrawal of 5,000; and 99.99. Balance 88,258.82. On the public chain: what the faucet gave, the
   deposit, Tempo's fees, and the 5,000 back.
     OUT=<scratch folder> npx tsx test/conformance.ts */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, erc20Abi, formatUnits, getAddress, http, zeroAddress } from "viem";
import { PATH_USD, PORTAL } from "../scenario.mjs";

const OUT = process.env.OUT!, ZONE = 5742371274753, RPC = "http://127.0.0.1:8544", N = `eip155:${ZONE}`;
mkdirSync(OUT, { recursive: true, mode: 0o700 });
const names = Object.fromEntries(readFileSync("names.env", "utf8").split("\n").filter(Boolean).map(l => { const [k, v] = l.split("="); return [k.replace("ACCT_", ""), v]; }));
for (const verb of ["grant", "revoke"]) execFileSync("node", ["readers.mjs", verb, "auditor2"], { stdio: "inherit" });

const key = (n: string) => { const f = join(OUT, `${n}.json`); writeFileSync(f, readFileSync(`keys/${n}.json`), { mode: 0o600 }); return f; };
const fp = (f: string) => "sha256:" + createHash("sha256").update(readFileSync(f)).digest("hex");
const grant = (reader: string, material: string, id: string) => ({ version: "read-grant/0", id: `urn:uuid:tempo-${id}`, family: "observer", method: "tempo-zone-reader",
    account: `${N}:${names.company}`, assets: [`${N}/erc20:${PATH_USD}`], reader: `${N}:${names[reader]}`,
    material: { kind: "the reader's own key", fingerprint: fp(material), held_by: "the test" }, from: "2026-12-18T00:00:00Z", revocable: "network",
    issued_by: `${N}:${names.company}`, issued_at: "2026-12-18T00:00:00Z" });
const until = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const req = (g: object, material: string) => ({ version: "read-request/0", action: "read", grant: g, material, period: { from: "2026-12-18T00:00:00Z", until },
    endpoints: [RPC], settings: { tempo_chain: 1337, zone_id: 1 } });
const auditor = key("auditor"), alice = key("alice"), bob = key("bob"), second = key("auditor2");
// the company's public account, as the chain's own events and its balance have it
const L1 = "http://127.0.0.1:8545", chain = createPublicClient({ transport: http(L1) }), id = await chain.getChainId(), token = { address: PATH_USD as `0x${string}`, abi: erc20Abi } as const, me = getAddress(names.company);
const events = (await chain.getContractEvents({ ...token, eventName: "Transfer", fromBlock: 0n })).map(l => ({ from: getAddress(l.args.from!), to: getAddress(l.args.to!), value: l.args.value! })).filter(e => e.from === me || e.to === me);
const FEES = getAddress("0xfeEC000000000000000000000000000000000000"), usd = (n: bigint) => { const [w, f = ""] = formatUnits(n, 6).split("."); return `${w}.${f.padEnd(6, "0")}`; };
const open = events.map(e => e.from === me ? [e.to === FEES ? "fee" : e.to === getAddress(PORTAL) ? "to own account" : "paid", usd(-e.value)] : [e.from === zeroAddress ? "funded" : e.from === getAddress(PORTAL) ? "from own account" : "received", usd(e.value)]);
const own = (portal: string) => ({ version: "read-request/0", action: "read", material: null, period: { from: "2026-12-18T00:00:00Z", until }, endpoints: [L1], settings: { portal },
    grant: { version: "read-grant/0", id: "urn:uuid:tempo-public", family: "public", method: "tempo-public-account", account: `eip155:${id}:${names.company}`, assets: [`eip155:${id}/erc20:${PATH_USD}`],
        from: "2026-12-18T00:00:00Z", revocable: "none", issued_by: `eip155:${id}:${names.company}`, issued_at: "2026-12-18T00:00:00Z" } });
if (!open.some(x => x[0] === "to own account" && x[1] === "-100000.000000") || !open.some(x => x[0] === "from own account" && x[1] === "5000.000000")) throw new Error(`the public account's month is not the one that was made: ${JSON.stringify(open)}`);
const cases = [
    { name: "the company's public account: into the zone and back, and Tempo's fees", request: own(PORTAL), expect: { movements: open, closing: usd(await chain.readContract({ ...token, functionName: "balanceOf", args: [me] })) } },
    { name: "the company's month, read by the auditor it named", request: req(grant("auditor", auditor, "auditor"), auditor),
      expect: { movements: [["public to private", "100000.000000"], ["paid", "-2500.000000"], ["paid", "-3100.500000"], ["paid", "-1875.250000"], ["received", "1234.560000"],
          ["paid", "-400.000000"], ["private to public", "-5000.000000"], ["paid", "-99.990000"]], references: ["", "", "", "", "INV-1041", "", "", ""], closing: "88258.820000" } },
    { name: "Alice's key, offered as the auditor's", request: req(grant("auditor", alice, "alice-key"), alice), expect: { error: "material-refused" } },
    { name: "a reader the company never named", request: req(grant("bob", bob, "bob"), bob), expect: { error: "access-refused" } },
    { name: "a reader the company named, then removed", request: req(grant("auditor2", second, "removed"), second), expect: { error: "access-refused" } },
];
writeFileSync(join(OUT, "conformance-case.json"), JSON.stringify({ version: "conformance-case/0", adapter: "tempo", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${join(OUT, "conformance-case.json")}`);
