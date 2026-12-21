/* The shared test's cases for the Fairblock adapter (spec/adapter.md), from the month test/scenario.ts made on Base Sepolia (its
   SCENARIO file, with each account's homomorphic key beside it):
     SCENARIO=<that file> MNEMONIC_FILE=<the test mnemonic> OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Each step's block is its request's; Fairblock's network carries a request out some blocks later (some twenty seconds on Base
   Sepolia), and the reader books it there: each edge of a period is put between two of them. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HDNodeWallet, JsonRpcProvider } from "ethers";

const need = (n: string) => process.env[n] ?? (() => { throw new Error(`set ${n}`); })();
const OUT = need("OUT"), file = need("SCENARIO"), s = JSON.parse(readFileSync(file, "utf8")) as { chain: number; token: string; contract: string; accounts: Record<string, string>; steps: { what: string; block: number }[] };
const ENDPOINTS = ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com"], NET = `eip155:${s.chain}`, ASSET = `${NET}/fblock:${s.contract}/${s.token}`;
const rpc = new JsonRpcProvider(ENDPOINTS[1]);
const step = (what: string) => s.steps.find(x => x.what === what) ?? (() => { throw new Error(`no step "${what}"`); })();
const timeOf = async (what: string) => Number((await rpc.getBlock(step(what).block))!.timestamp);
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";

/** A file of material, readable by this user only, and its fingerprint. */
function material(name: string, text: string) {
    const f = join(OUT, `fairblock-${name}`);
    writeFileSync(f, text, { mode: 0o600 });
    return { file: f, fingerprint: "sha256:" + createHash("sha256").update(text).digest("hex") };
}
const keyOf = Object.fromEntries(["company", "customer", "supplier"].map(n => [n, material(`${n}.key`, readFileSync(join(dirname(file), `fairblock-${n}.key`), "utf8"))] as const));
const walletKey = material("company-wallet.key", HDNodeWallet.fromPhrase(readFileSync(need("MNEMONIC_FILE"), "utf8").trim(), undefined, "m/44'/60'/0'/0/0").privateKey);
const phrase = material("a-recovery-phrase", "abandon ".repeat(11) + "about");
// the account's public key, which anyone reads on the contract, with a secret that is not its own
const halfRight = material("public-key-other-secret.key", Buffer.concat([Buffer.from(readFileSync(keyOf.company.file, "utf8"), "base64").subarray(0, 32), Buffer.from(crypto.getRandomValues(new Uint8Array(32)))]).toString("base64"));

const first = await timeOf("the supplier opens its confidential account") + 1, last = await timeOf("the company withdraws 0.40") + 120;
function request(name: string, who: string, mat: { file: string; fingerprint: string }, from = first, until = last) {
    const id = `${NET}:${s.accounts[who]}`;
    return { version: "read-request/0", action: "read", material: mat.file, period: { from: iso(from), until: iso(until) }, endpoints: ENDPOINTS, settings: {},
        grant: { version: "read-grant/0", id: `urn:uuid:fairblock-${name}`, family: "decrypt", method: "fairblock-homomorphic-key", account: id, assets: [ASSET],
            material: { kind: "the account's homomorphic key: it reads, and signs nothing", fingerprint: mat.fingerprint, held_by: "the test" },
            from: "2026-12-01T00:00:00Z", revocable: "none", issued_by: id, issued_at: iso(first) } };
}

const { customer, supplier } = s.accounts;
const cases = [
    { name: "the company's month, by its homomorphic key", request: request("company", "company", keyOf.company),
        expect: { movements: [["public to private", "5.00"], ["received", "1.23"], ["received", "0.45"], ["paid", "-2.50"], ["paid", "-1.10"], ["private to public", "-0.40"]],
            parties: ["", customer, customer, supplier, supplier, ""], closing: "2.68" } },
    { name: "the supplier's month", request: request("supplier", "supplier", keyOf.supplier), expect: { movements: [["received", "2.50"], ["received", "1.10"]], closing: "3.60" } },
    { name: "the customer's month", request: request("customer", "customer", keyOf.customer), expect: { movements: [["public to private", "2.00"], ["paid", "-1.23"], ["paid", "-0.45"]], closing: "0.32" } },
    { name: "the company from a payment in the middle of the month to another", request: request("company-middle", "company", keyOf.company,
        await timeOf("the customer pays the company 0.45"), await timeOf("the company pays the supplier 1.10")),
        expect: { movements: [["received", "0.45"], ["paid", "-2.50"]], closing: "4.18" } },
    { name: "the supplier's key under the company's name", request: request("supplier-as-company", "company", keyOf.supplier), expect: { error: "material-refused" } },
    { name: "the company's wallet key, which can spend", request: request("wallet-key", "company", walletKey), expect: { error: "material-refused" } },
    { name: "a recovery phrase, which can spend", request: request("phrase", "company", phrase), expect: { error: "material-refused" } },
    { name: "the account's public key with a secret that is not its own", request: request("half-right", "company", halfRight), expect: { error: "material-refused" } },
    // the deposit asked for before the period and carried out in it: its request is found before the period
    { name: "the company from between its deposit's request and its carrying-out", request: request("company-between", "company", keyOf.company, await timeOf("the company deposits 5.00") + 1),
        expect: { movements: [["public to private", "5.00"], ["received", "1.23"], ["received", "0.45"], ["paid", "-2.50"], ["paid", "-1.10"], ["private to public", "-0.40"]], closing: "2.68" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "fairblock", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
