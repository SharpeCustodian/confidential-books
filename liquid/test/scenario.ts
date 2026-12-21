/* The shared test's month on Liquid testnet. A test asset of the company's own issuing (100,000.00000000 TUSD, 8 decimals, as
   USDt on Liquid has: it is in no registry, so the cases give its precision), every output confidential. Before the month the
   company issues it, sends the customer and the supplier a little L-BTC for their fees, and pays the customer 5,000; then:

     the customer pays the company 1,234.56                    received   +1,234.56
     the customer pays the company 777.77                      received     +777.77
     the company pays the supplier 2,500 and then 3,100.50     paid       -2,500.00, -3,100.50
     the company moves 1,000 to another address of its own     nothing (a fee in L-BTC)
     the company pays the supplier 99.99                       paid          -99.99
                                                               the company holds 91,311.84

   Run test/setup.ts first (the company needs about 0.002 test L-BTC, from liquidtestnet.com/faucet). Each step waits for its
   block. What was done is written to .keys/month.json, for test/conformance.ts. */
import { writeFileSync } from "node:fs";
import { Address, AssetId, EsploraClient, type TxBuilder, type Wollet } from "lwk_node";
import { network, wallet } from "./setup.js";

const ESPLORA = "https://blockstream.info/liquidtestnet/api";
const client = new EsploraClient(network, ESPLORA, false, 2, false);
const LBTC = network.policyAsset();
const of = (x: number) => BigInt(Math.round(x * 100)) * 1_000_000n;   // TUSD in its 8 decimals
const steps: { what: string; txid: string; height: number; fee: string; to?: string }[] = [];

async function sync(w: Wollet) { const u = await client.fullScan(w); if (u) w.applyUpdate(u); }
async function confirmed(txid: string): Promise<number> {
    for (let i = 0; i < 90; i++) {
        const r = await fetch(`${ESPLORA}/tx/${txid}/status`).then(r => (r.ok ? r.json() : null)).catch(() => null) as { confirmed?: boolean; block_height?: number } | null;
        if (r?.confirmed && r.block_height) return r.block_height;
        await new Promise(r => setTimeout(r, 5000));
    }
    throw new Error(`${txid} was not in a block after seven minutes`);
}
/** A wallet's next unused address, as it stands at the server. */
async function fresh(who: string): Promise<Address> { const { wollet } = wallet(who); await sync(wollet); return wollet.address(null).address(); }

/** One transaction from `who`, built by the kit, signed, sent, and waited on until it is in a block. */
async function send(who: string, what: string, build: (b: TxBuilder, w: Wollet) => TxBuilder, to?: Address): Promise<string> {
    const { signer, wollet } = wallet(who);
    await sync(wollet);
    const pset = build(network.txBuilder(), wollet).finish(wollet);
    const tx = wollet.finalize(signer.sign(pset)).extractTx();
    const txid = (await client.broadcastTx(tx)).toString(), height = await confirmed(txid);
    steps.push({ what, txid, height, fee: tx.fee(LBTC).toString(), ...(to ? { to: to.toUnconfidential().toString() } : {}) });
    console.log(`${what}: ${txid} in block ${height}`);
    return txid;
}

// before the month: the asset, L-BTC for the others' fees, and the customer's 5,000
let asset = "";
const lbtcBefore = await (async () => { const { wollet } = wallet("company"); await sync(wollet); return BigInt((wollet.balance().toJSON() as Record<string, string | number>)[LBTC.toString()] ?? 0); })();
{
    const { signer, wollet } = wallet("company");
    const receiver = await fresh("company");
    await sync(wollet);
    const pset = network.txBuilder().issueAsset(of(100_000), receiver, 0n, null, null).finish(wollet);
    asset = wollet.psetDetails(pset).inputsIssuances().find(i => i.isIssuance())!.asset()!.toString();
    const tx = wollet.finalize(signer.sign(pset)).extractTx();
    const txid = (await client.broadcastTx(tx)).toString(), height = await confirmed(txid);
    steps.push({ what: "the company issues 100,000 TUSD", txid, height, fee: tx.fee(LBTC).toString() });
    console.log(`the company issues 100,000 TUSD (${asset}): ${txid} in block ${height}`);
}
const TUSD = new AssetId(asset);
const customerFees = await fresh("customer"), supplierFees = await fresh("supplier");
await send("company", "the company sends the customer and the supplier L-BTC for fees", b => b.addLbtcRecipient(customerFees, 30_000n).addLbtcRecipient(supplierFees, 30_000n));
const customer5000 = await fresh("customer");
await send("company", "the company pays the customer 5,000", b => b.addRecipient(customer5000, of(5000), TUSD), customer5000);

// the month
for (const [who, whom, amount, what] of [
    ["customer", "company", 1234.56, "the customer pays the company 1,234.56"],
    ["customer", "company", 777.77, "the customer pays the company 777.77"],
    ["company", "supplier", 2500, "the company pays the supplier 2,500"],
    ["company", "supplier", 3100.5, "the company pays the supplier 3,100.50"],
    ["company", "company", 1000, "the company moves 1,000 to another address of its own"],
    ["company", "supplier", 99.99, "the company pays the supplier 99.99"],
] as const) {
    const address = await fresh(whom);
    await send(who, what, b => b.addRecipient(address, of(amount), TUSD), address);
}

writeFileSync(".keys/month.json", JSON.stringify({ asset, lbtcBefore: lbtcBefore.toString(), steps }, null, 2) + "\n", { mode: 0o600 });
console.log(`\n${steps.length} steps written to .keys/month.json`);
