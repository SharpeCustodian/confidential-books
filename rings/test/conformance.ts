/* The shared test's cases for the Solana Privacy Rings adapter (spec/adapter.md), from the month test/scenario.ts made on
   devnet (written to .keys/month.json):
     npx tsx test/setup.ts                    the test accounts; the company needs about 1 devnet SOL
     HELIUS_DEVNET=https://devnet.helius-rpc.com/?api-key=… npx tsx test/scenario.ts
     OUT=<scratch dir> npx tsx test/conformance.ts
     HELIUS_DEVNET=… npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   The first endpoint of every case is env:HELIUS_DEVNET, read from the environment when the case runs: Helius's indexer
   needs a key, and a key is never written to a case file. Each account's derivation seed is written to its own file in OUT,
   readable by this user only. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { derivationSeed } from "./seed.js";
import { keypair } from "./setup.js";

const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const m = JSON.parse(readFileSync(".keys/month.json", "utf8")) as { mint: string; steps: { what: string; signature: string; slot: string }[] };
const seeds: Record<string, string> = JSON.parse(readFileSync(".keys/rings-keys.json", "utf8"));
const NET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", CHAIN = "https://api.devnet.solana.com";

/** Solana's own time of a step's slot. */
async function timeOf(what: string): Promise<number> {
    const slot = Number(m.steps.find(s => s.what === what)?.slot ?? (() => { throw new Error(`no step "${what}"`); })());
    const r = await fetch(CHAIN, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockTime", params: [slot] }) });
    return (await r.json() as { result: number }).result;
}
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const address = (name: string) => String(keypair(name).toSolanaSigner().address);

/** A file of material, readable by this user only, and its fingerprint. */
function material(name: string, text: string) {
    const file = join(OUT, `rings-${name}`);
    writeFileSync(file, text, { mode: 0o600 });
    return { file, fingerprint: "sha256:" + createHash("sha256").update(text).digest("hex") };
}
const seedOf = Object.fromEntries(await Promise.all(["company", "customer", "supplier", "contractor"].map(async n => [n, material(`${n}.seed`, await derivationSeed(n, seeds[n]))] as const)));
const keypairFile = material("a-solana-keypair.json", JSON.stringify(Array.from(crypto.getRandomValues(new Uint8Array(64)))));

const first = await timeOf("fund the customer and the supplier"), last = await timeOf("the company pays 99.99 to the supplier's public account");
function request(name: string, account: string, mat: { file: string; fingerprint: string }, from = first - 1, until = last + 1, endpoints = ["env:HELIUS_DEVNET", CHAIN]) {
    const id = `${NET}:${address(account)}`;
    return { version: "read-request/0", action: "read", material: mat.file, period: { from: iso(from), until: iso(until) }, endpoints, settings: {},
        grant: { version: "read-grant/0", id: `urn:uuid:rings-${name}`, family: "view", method: "privacy-rings-derivation-seed", account: id, assets: [`${NET}/token:${m.mint}`],
            material: { kind: "the account's derivation seed: it reads, and cannot spend", fingerprint: mat.fingerprint, held_by: "the test" },
            from: "2026-12-01T00:00:00Z", revocable: "forward", issued_by: id, issued_at: iso(first) } };
}
const paidBefore = await timeOf("the company pays the contractor 1,000 privately"), replacedAt = await timeOf("the contractor replaces its viewing key"), paidAfter = await timeOf("the company pays the contractor 2,000 under its new key");

const customer = address("customer"), supplier = address("supplier");
const cases = [
    { name: "the company's month, by its derivation seed", request: request("company", "company", seedOf.company),
        expect: { movements: [["public to private", "50000.000000"], ["received", "1234.560000"], ["received", "777.770000"], ["paid", "-2500.000000"], ["paid", "-3100.500000"],
            ["private to public", "-400.000000"], ["paid", "-99.990000"]], parties: ["", customer, customer, supplier, supplier, "", supplier], closing: "45911.840000" } },
    { name: "the supplier's month: paid privately twice, and once to its public account, which is not this balance", request: request("supplier", "supplier", seedOf.supplier),
        expect: { movements: [["received", "2500.000000"], ["received", "3100.500000"]], closing: "5600.500000" } },
    { name: "the customer's month: what it paid into another's private balance from its public one is not in its own", request: request("customer", "customer", seedOf.customer),
        expect: { movements: [["public to private", "5000.000000"], ["paid", "-1234.560000"]], closing: "3765.440000" } },
    { name: "the company from a payment in the middle of the month to another", request: request("company-middle", "company", seedOf.company,
        await timeOf("the customer pays 777.77 into the company's private balance from its public one"), await timeOf("the company takes 400 back to its public balance")),
        expect: { movements: [["received", "777.770000"], ["paid", "-2500.000000"], ["paid", "-3100.500000"]], closing: "46411.830000" } },
    { name: "the supplier's seed under the company's name", request: request("supplier-as-company", "company", seedOf.supplier), expect: { error: "material-refused" } },
    { name: "a Solana keypair, which can spend", request: request("keypair", "company", keypairFile), expect: { error: "material-refused" } },
    { name: "the contractor's seed, before it replaced its viewing key", request: request("contractor-before", "contractor", seedOf.contractor, paidBefore - 1, replacedAt),
        expect: { movements: [["received", "1000.000000"]], closing: "1000.000000" } },
    { name: "the contractor's seed, from its replacement: none of what came after", request: request("contractor-after", "contractor", seedOf.contractor, replacedAt, paidAfter + 1),
        expect: { movements: [], problems: 1 } },
    { name: "the contractor's seed, through its replacement: stopped there", request: request("contractor-through", "contractor", seedOf.contractor, paidBefore - 1, paidAfter + 1),
        expect: { movements: [["received", "1000.000000"]], problems: 1 } },
    { name: "an indexer of another network: refused, not read as empty books", request: request("other-network", "company", seedOf.company, first - 1, last + 1, ["https://api.mainnet-beta.solana.com", CHAIN]),
        expect: { error: "request-invalid" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "rings", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
