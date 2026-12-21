/* The shared test's cases for the Liquid adapter (spec/adapter.md), from the month test/scenario.ts made on Liquid testnet
   (written to .keys/month.json):
     npx tsx test/setup.ts                    the test wallets; the company needs about 0.002 test L-BTC
     npx tsx test/scenario.ts
     OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Each wallet's CT descriptor is written to its own file in OUT, readable by this user only. Whom a payment came from is the
   payer's address that its first input spent, as the payer's own wallet has it. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EsploraClient } from "lwk_node";
import { network, wallet } from "./setup.js";

const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const m = JSON.parse(readFileSync(".keys/month.json", "utf8")) as { asset: string; lbtcBefore: string; steps: { what: string; txid: string; height: number; fee: string; to?: string }[] };
const NET = "bip122:a771da8e52ee6ad581ed1e9a99825e5b", ENDPOINTS = ["https://blockstream.info/liquidtestnet/api", "https://liquid.network/liquidtestnet/api"];
const LBTC = network.policyAsset().toString();
const get = async (path: string) => { const r = await fetch(`${ENDPOINTS[1]}${path}`); if (!r.ok) throw new Error(`${path}: ${r.status}`); return r.text(); };
const step = (what: string) => m.steps.find(s => s.what === what) ?? (() => { throw new Error(`no step "${what}"`); })();
/** The time of a step's block, as the block has it. */
async function timeOf(what: string): Promise<number> {
    const hash = (await get(`/block-height/${step(what).height}`)).trim();
    return (JSON.parse(await get(`/block/${hash}`)) as { timestamp: number }).timestamp;
}
/** Whom a payment in came from: the address its first input spent. That it is the payer's own is checked against the payer's wallet. */
async function payer(what: string, who: string): Promise<string> {
    const tx = JSON.parse(await get(`/tx/${step(what).txid}`)) as { vin: { prevout: { scriptpubkey: string; scriptpubkey_address: string } }[] };
    const { wollet } = wallet(who), u = await new EsploraClient(network, ENDPOINTS[1], false, 2, false).fullScan(wollet);
    if (u) wollet.applyUpdate(u);
    const own = new Set(wollet.txos().map(o => o.scriptPubkey().toString()));
    if (!own.has(tx.vin[0].prevout.scriptpubkey)) throw new Error(`the first input of "${what}" is not the ${who}'s`);
    return tx.vin[0].prevout.scriptpubkey_address;
}
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const at8 = (n: bigint) => { const s = n.toString().replace("-", "").padStart(9, "0"); return `${n < 0n ? "-" : ""}${s.slice(0, -8)}.${s.slice(-8)}`; };

/** A file of material, readable by this user only, and its fingerprint. */
function material(name: string, text: string) {
    const file = join(OUT, `liquid-${name}`);
    writeFileSync(file, text, { mode: 0o600 });
    return { file, fingerprint: "sha256:" + createHash("sha256").update(text).digest("hex") };
}
const descriptorOf = Object.fromEntries(["company", "customer", "supplier"].map(n => [n, material(`${n}.descriptor`, wallet(n).descriptor.toString())] as const));
const company = wallet("company").descriptor.toString();
// what can spend, or opens nothing, in a descriptor's shape: a private key where the public one goes (random, of no wallet), and
// a public blinding key where the private one goes
const tprv = "tprv8ZgxMBicQKsPd" + Array.from(crypto.getRandomValues(new Uint8Array(70)), b => "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[b % 58]).join("").slice(0, 94);
const spending = material("a-descriptor-with-a-private-key", company.replace(/\]tpub[1-9A-HJ-NP-Za-km-z]+/, `]${tprv}`).replace(/#[a-z0-9]{8}$/, ""));
const publicBlinding = material("a-descriptor-with-a-public-blinding-key", company.replace(/^ct\(slip77\([0-9a-f]{64}\)/, "ct(02" + "a1".repeat(32)).replace(/#[a-z0-9]{8}$/, ""));
const phrase = material("a-recovery-phrase", "abandon ".repeat(11) + "about");
// the receiving chain alone: the same wallet id as the whole wallet (ELIP-152), without its change addresses
const receivingOnly = material("the-receiving-chain-alone", company.replace("/<0;1>/*", "/0/*").replace(/#[a-z0-9]{8}$/, ""));

const first = await timeOf("the customer pays the company 1,234.56"), last = await timeOf("the company pays the supplier 99.99");
function request(name: string, account: string, mat: { file: string; fingerprint: string }, asset = m.asset, from = first - 1, until = last + 1) {
    const id = `${NET}:${wallet(account).wollet.dwid()}`;
    return { version: "read-request/0", action: "read", material: mat.file, period: { from: iso(from), until: iso(until) }, endpoints: ENDPOINTS,
        settings: asset === m.asset ? { precision: 8 } : {}, ...(asset === LBTC ? { fees: true } : {}),
        grant: { version: "read-grant/0", id: `urn:uuid:liquid-${name}`, family: "view", method: "liquid-ct-descriptor", account: id, assets: [`${NET}/elip144:${asset}`],
            material: { kind: "the wallet's CT descriptor: it reads, and cannot spend", fingerprint: mat.fingerprint, held_by: "the test" },
            from: "2026-12-01T00:00:00Z", revocable: "none", issued_by: id, issued_at: iso(first) } };
}

// the company's L-BTC: what it had, less what it sent the others for fees, less every fee it paid
const companySteps = m.steps.filter(s => s.what.startsWith("the company"));
const lbtcClosing = BigInt(m.lbtcBefore) - 60_000n - companySteps.reduce((n, s) => n + BigInt(s.fee), 0n);
const monthFees = companySteps.filter(s => s.height >= step("the customer pays the company 1,234.56").height);
const supplierAt = (what: string) => step(what).to!, customerPays = [await payer("the customer pays the company 1,234.56", "customer"), await payer("the customer pays the company 777.77", "customer")];
const cases = [
    { name: "the company's month, by its CT descriptor", request: request("company", "company", descriptorOf.company),
        expect: { movements: [["received", "1234.56000000"], ["received", "777.77000000"], ["paid", "-2500.00000000"], ["paid", "-3100.50000000"], ["paid", "-99.99000000"]],
            parties: [...customerPays, supplierAt("the company pays the supplier 2,500"), supplierAt("the company pays the supplier 3,100.50"), supplierAt("the company pays the supplier 99.99")],
            closing: "91311.84000000" } },
    { name: "the supplier's month", request: request("supplier", "supplier", descriptorOf.supplier),
        expect: { movements: [["received", "2500.00000000"], ["received", "3100.50000000"], ["received", "99.99000000"]], closing: "5700.49000000" } },
    { name: "the customer's month: 5,000 before it, two payments in it", request: request("customer", "customer", descriptorOf.customer),
        expect: { movements: [["paid", "-1234.56000000"], ["paid", "-777.77000000"]], closing: "2987.67000000" } },
    { name: "the company from a payment in the middle of the month to another", request: request("company-middle", "company", descriptorOf.company, m.asset,
        await timeOf("the customer pays the company 777.77"), await timeOf("the company moves 1,000 to another address of its own")),
        expect: { movements: [["received", "777.77000000"], ["paid", "-2500.00000000"], ["paid", "-3100.50000000"]], closing: "91411.83000000" } },
    { name: "the company's L-BTC in the month: a fee on each of its transactions, and nothing else", request: request("company-lbtc", "company", descriptorOf.company, LBTC),
        expect: { movements: monthFees.map(s => ["fee", at8(-BigInt(s.fee))]), closing: at8(lbtcClosing) } },
    { name: "the supplier's descriptor under the company's name", request: request("supplier-as-company", "company", descriptorOf.supplier), expect: { error: "material-refused" } },
    { name: "a descriptor with a private key in it, which can spend", request: request("private-key", "company", spending), expect: { error: "material-refused" } },
    { name: "a descriptor whose blinding key is public, which opens nothing", request: request("public-blinding", "company", publicBlinding), expect: { error: "material-refused" } },
    { name: "a recovery phrase, which can spend", request: request("phrase", "company", phrase), expect: { error: "material-refused" } },
    { name: "the receiving chain alone, which has the wallet's id and not its change", request: request("receiving-only", "company", receivingOnly), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "liquid", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
