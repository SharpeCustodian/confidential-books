/* The shared test's cases for the Aptos adapter (spec/adapter.md), from the month test/scenario.ts made on Aptos devnet
   (written to .keys/month.json):
     npx tsx test/setup.ts                    the test accounts, funded from devnet's faucet
     npx tsx test/scenario.ts
     OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Each account's decryption key is written to its own file in OUT, readable by this user only. Devnet is wiped from time to
   time, and its chain id changes with it: the cases are made again from a new month after each. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { account, addressOf, APT, INDEXER, NODE } from "./setup.js";

const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const m = JSON.parse(readFileSync(".keys/month.json", "utf8")) as { chain: number; steps: { what: string; version: string; timestamp: string }[] };
const NET = `aptos:${m.chain}`;
const step = (what: string) => m.steps.find(s => s.what === what) ?? (() => { throw new Error(`no step "${what}"`); })();
const timeOf = (what: string) => Math.floor(Number(step(what).timestamp) / 1e6);
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";

/** A file of material, readable by this user only, and its fingerprint. */
function material(name: string, text: string) {
    const file = join(OUT, `aptos-${name}`);
    writeFileSync(file, text, { mode: 0o600 });
    return { file, fingerprint: "sha256:" + createHash("sha256").update(text).digest("hex") };
}
const dkOf = Object.fromEntries(["company", "customer", "supplier"].map(n => [n, material(`${n}.dk`, account(n).dkHex)] as const));
const supplierNew = material("supplier.dk2", account("supplier", "dk2").dkHex);
const signingKey = material("company-signing-key", account("company").keyHex);
const signingKeyAip80 = material("company-signing-key-aip80", `ed25519-priv-0x${account("company").keyHex}`);
const phrase = material("a-recovery-phrase", "abandon ".repeat(11) + "about");

const first = timeOf("the company deposits 2"), last = timeOf("the company withdraws 0.0099 to the supplier");
function request(name: string, who: string, mat: { file: string; fingerprint: string }, from = first - 1, until = last + 1) {
    const id = `${NET}:${addressOf(who)}`;
    return { version: "read-request/0", action: "read", material: mat.file, period: { from: iso(from), until: iso(until) }, endpoints: [INDEXER, NODE], settings: {},
        grant: { version: "read-grant/0", id: `urn:uuid:aptos-${name}`, family: "decrypt", method: "aptos-confidential-decryption-key", account: id, assets: [`${NET}/fungible:${APT}`],
            material: { kind: "the account's decryption key: it reads, and cannot sign", fingerprint: mat.fingerprint, held_by: "the test" },
            from: "2026-12-01T00:00:00Z", revocable: "forward", issued_by: id, issued_at: iso(first) } };
}

const customer = addressOf("customer"), supplier = addressOf("supplier");
const cases = [
    { name: "the company's month, by its decryption key", request: request("company", "company", dkOf.company),
        expect: { movements: [["public to private", "2.00000000"], ["received", "0.12345678"], ["received", "0.07770000"], ["paid", "-0.25000000"], ["paid", "-0.31005000"],
            ["private to public", "-0.04000000"], ["paid", "-0.00990000"]], parties: ["", customer, customer, supplier, supplier, "", supplier], closing: "1.59120678" } },
    { name: "the supplier's month: paid confidentially twice, and once to its public balance, which is not this one", request: request("supplier", "supplier", dkOf.supplier),
        expect: { movements: [["received", "0.25000000"], ["received", "0.31005000"]], closing: "0.56005000" } },
    { name: "the customer's month", request: request("customer", "customer", dkOf.customer),
        expect: { movements: [["public to private", "1.00000000"], ["paid", "-0.12345678"], ["paid", "-0.07770000"]], closing: "0.79884322" } },
    { name: "the company from a payment in the middle of the month to another", request: request("company-middle", "company", dkOf.company,
        timeOf("the customer pays the company 0.12345678"), timeOf("the company withdraws 0.04 to its public balance")),
        expect: { movements: [["received", "0.12345678"], ["received", "0.07770000"], ["paid", "-0.25000000"], ["paid", "-0.31005000"]], closing: "1.64110678" } },
    { name: "the supplier's first key, from when it replaced it: none of what came after", request: request("supplier-old-after", "supplier", dkOf.supplier,
        timeOf("the supplier replaces its key"), timeOf("the company pays the supplier 0.01 under its new key") + 1),
        expect: { movements: [], problems: 1 } },
    { name: "the supplier's first key, through its replacement: stopped there", request: request("supplier-old-all", "supplier", dkOf.supplier,
        first - 1, timeOf("the company pays the supplier 0.01 under its new key") + 1),
        expect: { movements: [["received", "0.25000000"], ["received", "0.31005000"]], problems: 1 } },
    { name: "the supplier's new key, from the replacement", request: request("supplier-new", "supplier", supplierNew,
        timeOf("the supplier replaces its key"), timeOf("the company pays the supplier 0.01 under its new key") + 1),
        expect: { movements: [["received", "0.01000000"]], closing: "0.57005000" } },
    // narrowed by ledger versions (positions): the opening and the closing are at those edges, as the movements are
    { name: "the company's month narrowed by ledger versions to the middle of it", request: { ...request("company-positions", "company", dkOf.company),
        positions: { first: step("the customer pays the company 0.12345678").version, last: step("the company pays the supplier 0.25").version } },
        expect: { movements: [["received", "0.12345678"], ["received", "0.07770000"], ["paid", "-0.25000000"]], closing: "1.95115678" } },
    { name: "the supplier's decryption key under the company's name", request: request("supplier-as-company", "company", dkOf.supplier), expect: { error: "material-refused" } },
    { name: "the company's signing key, which can spend", request: request("signing-key", "company", signingKey), expect: { error: "material-refused" } },
    { name: "the company's signing key as Aptos writes it, which can spend", request: request("signing-key-aip80", "company", signingKeyAip80), expect: { error: "material-refused" } },
    { name: "a recovery phrase, which can spend", request: request("phrase", "company", phrase), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "aptos", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
