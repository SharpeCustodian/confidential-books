/* Two endpoints, each at a ledger of its own: what is used of a contract's entry must be the same on both, and what moves by itself need
   not be. Both are made up here, and hold a busy account and a token's instance. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Address, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { G, H, mul } from "../src/crypto.js";
import { accountRecord, confirmedBy, connect, tokenSetting, viewingKeyOf } from "../src/read.js";

const token = StrKey.encodeContract(Buffer.alloc(32, 7)), account = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9)), registry = StrKey.encodeContract(Buffer.alloc(32, 8));
const bytes = (n: bigint, base = G) => { const { x, y } = mul(base, n).toAffine(); return Buffer.from([x, y].map(c => c.toString(16).padStart(64, "0")).join(""), "hex"); };
interface Holds { ledger?: number; spend?: bigint; pvk?: bigint; supply?: number; auditor?: string; gone?: boolean }
const symbol = (s: string) => xdr.ScVal.scvSymbol(s);

/** An endpoint whose token holds this. */
async function endpoint(h: Holds): Promise<string> {
    const record = xdr.ScVal.scvMap(Object.entries({ auditor_id: nativeToScVal(1, { type: "u32" }), receiving_commitment: xdr.ScVal.scvBytes(bytes(5n)), spendable_commitment: xdr.ScVal.scvBytes(bytes(h.spend ?? 6n)),
        spending_public_key: xdr.ScVal.scvBytes(bytes(3n)), viewing_public_key: xdr.ScVal.scvBytes(bytes(h.pvk ?? 4n, H)) }).map(([k, val]) => new xdr.ScMapEntry({ key: symbol(k), val })));
    const setting = (k: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([symbol(k)]), val });
    const instance = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1) as never),
        storage: [setting("Auditor", new Address(h.auditor ?? registry).toScVal()), setting("TotalSupply", nativeToScVal(h.supply ?? 1, { type: "i128" }))] }));
    const server = createServer(async (req, res) => {
        let body = ""; for await (const c of req) body += c;
        const { id, params } = JSON.parse(body), key = xdr.LedgerKey.fromXDR(params.keys[0], "base64") as unknown as { value: { key: xdr.ScVal; contract: xdr.ScAddress; durability: xdr.ContractDataDurability } };
        const of = key.value.key, val = (of as unknown as { type: string }).type === "scvVec" ? record : instance;
        const data = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract: key.value.contract, key: of, durability: key.value.durability, val }));
        res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, result: { latestLedger: 100, entries: h.gone ? [] : [{ key: params.keys[0], xdr: data.toXDR("base64"), lastModifiedLedgerSeq: h.ledger ?? 90 }] } }));
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    server.unref();
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function two(a: Holds, b: Holds) { const [x, y] = await Promise.all([endpoint(a), endpoint(b)]); confirmedBy(x, y); return connect(x); }

let passed = 0, failed = 0;
async function test(name: string, run: () => Promise<unknown>, want: string) {
    const got = await run().then(String, e => (e as Error).message);
    if (got === want || (want.startsWith("…") && got.includes(want.slice(1)))) { passed++; console.log(`PASS  ${name}`); } else { failed++; console.error(`FAIL  ${name}: ${got}, not ${want}`); }
}
const DIFFER = "…do not give the same answer to getContractData", key = (n: bigint) => mul(H, n).toHex();
const busy = await two({ ledger: 90, spend: 6n }, { ledger: 91, spend: 7n });
await Promise.all([
    test("another's viewing key, while its balance moves from one ledger to the next", async () => (await viewingKeyOf(busy, token, account)).toHex(), key(4n)),
    test("another's viewing key, where one endpoint gives another", async () => viewingKeyOf(await two({}, { pvk: 8n }), token, account), DIFFER),
    test("the whole record of the account that is read, where the two are the same", async () => { const r = await accountRecord(await two({}, {}), token, account); return [r.pvk.toHex() === key(4n), r.auditorId, r.ledger].join(); }, "true,1,90"),
    test("the whole record, where a balance is another on one of them", async () => accountRecord(busy, token, account), DIFFER),
    test("the whole record, where one says it was changed later", async () => accountRecord(await two({}, { ledger: 91 }), token, account), DIFFER),
    test("a setting of the token, while its supply moves", async () => tokenSetting(await two({ supply: 1 }, { supply: 2, ledger: 95 }), token, "Auditor"), registry),
    test("a setting of the token, where one endpoint gives another", async () => tokenSetting(await two({}, { auditor: token }), token, "Auditor"), DIFFER),
    test("an account that one of them does not have", async () => viewingKeyOf(await two({}, { gone: true }), token, account), `${account} has no account on the confidential token ${token}`),
]);
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
