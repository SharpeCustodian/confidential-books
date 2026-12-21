/* The shared test's cases for the Bubble adapter (spec/adapter.md), from the month test/scenario/month-scenario.ts made on
   Sepolia (its SCENARIO file):
     SCENARIO=<that file> MNEMONIC_FILE=<the test mnemonic> OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   The readers' keys are the mnemonic's (its fourth and fifth accounts), each written to its own file in OUT, readable by this
   user only, never printed. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HDNodeWallet, JsonRpcProvider } from "ethers";

const need = (n: string) => process.env[n] ?? (() => { throw new Error(`set ${n}`); })();
const OUT = need("OUT"), s = JSON.parse(readFileSync(need("SCENARIO"), "utf8")) as { chain: number; token: string; accounts: Record<string, string>; steps: { what: string; tx: string; block: number }[] };
const phrase = readFileSync(need("MNEMONIC_FILE"), "utf8").trim();
const account = (i: number) => HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${i}`);
const ENDPOINTS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"], NET = `eip155:${s.chain}`, ASSET = `${NET}/perc20:${s.token}`;
const rpc = new JsonRpcProvider(ENDPOINTS[0]);
const step = (what: string) => s.steps.find(x => x.what === what) ?? (() => { throw new Error(`no step "${what}"`); })();
const timeOf = async (what: string) => Number((await rpc.getBlock(step(what).block))!.timestamp);
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";

/** A file of material, readable by this user only, and its fingerprint. */
function material(name: string, text: string) {
    const file = join(OUT, `bubble-${name}`);
    writeFileSync(file, text, { mode: 0o600 });
    return { file, fingerprint: "sha256:" + createHash("sha256").update(text).digest("hex") };
}
const readerKey = material("reader.key", account(3).privateKey), reader2Key = material("reader2.key", account(4).privateKey);
const companyKey = material("company.key", account(0).privateKey), strangerKey = material("stranger.key", HDNodeWallet.createRandom().privateKey);

const first = await timeOf("the company shields 50,000"), last = await timeOf("the company unshields 400");
function request(name: string, who: string, mat: { file: string; fingerprint: string }, reader = s.accounts.reader, from = first - 1, until = last + 1) {
    const id = `${NET}:${s.accounts[who]}`;
    return { version: "read-request/0", action: "read", material: mat.file, period: { from: iso(from), until: iso(until) }, endpoints: ENDPOINTS, settings: {},
        grant: { version: "read-grant/0", id: `urn:uuid:bubble-${name}`, family: "decrypt", method: "bubble-view-permission", account: id, assets: [ASSET], reader: `${NET}:${reader}`,
            material: { kind: "the reader's own key: it signs the reader's requests and holds nothing of the account's", fingerprint: mat.fingerprint, held_by: "the test" },
            from: "2026-12-01T00:00:00Z", revocable: "network", issued_by: id, issued_at: iso(first) } };
}

const { customer, supplier } = s.accounts;
const cases = [
    { name: "the company's month, by the reader it gave full view permission", request: request("company", "company", readerKey),
        expect: { movements: [["public to private", "50000.000000"], ["received", "1234.560000"], ["received", "777.770000"], ["paid", "-2500.000000"], ["paid", "-3100.500000"], ["private to public", "-400.000000"]],
            parties: ["", customer, customer, supplier, supplier, ""], closing: "46011.830000" } },
    // a permission for one token: Bubble opens the account's balances to the reader, and, as it answers on Sepolia, not the amounts of
    // its transfers (403): each amount is the balance step's alone, and said so
    { name: "the supplier's month, by the reader it gave view permission for this token: its balances open, its transfers' amounts do not", request: request("supplier", "supplier", readerKey),
        expect: { movements: [["received", "2500.000000"], ["received", "3100.500000"]], closing: "5600.500000", problems: 2 } },
    { name: "the company from a payment in the middle of the month to another", request: request("company-middle", "company", readerKey, s.accounts.reader,
        await timeOf("the customer pays the company 1,234.56 privately"), await timeOf("the company pays the supplier 3,100.50 privately")),
        expect: { movements: [["received", "1234.560000"], ["received", "777.770000"], ["paid", "-2500.000000"]], closing: "49512.330000" } },
    { name: "the customer, which gave this reader no permission", request: request("customer", "customer", readerKey), expect: { error: "access-refused" } },
    { name: "the company, by the reader whose permission it took back", request: request("company-revoked", "company", reader2Key, s.accounts.reader2), expect: { error: "access-refused" } },
    { name: "the company's own key, which can spend", request: request("own-key", "company", companyKey), expect: { error: "material-refused" } },
    { name: "a key that is not the grant's reader's", request: request("stranger", "company", strangerKey), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "bubble", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
