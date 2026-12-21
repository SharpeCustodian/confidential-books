/* The test wallets for the shared test on Liquid testnet: a company, a customer and a supplier, each a mnemonic made here if
   missing (in .keys, readable by this user only, never printed). Prints each wallet's first address and what it holds; the
   company needs test L-BTC for fees (liquidtestnet.com/faucet), and the script stops until it has some. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Mnemonic, Network, Signer, Wollet } from "lwk_node";

const KEYS = ".keys/liquid-keys.json", NAMES = ["company", "customer", "supplier"] as const;
export const network = Network.testnet();
mkdirSync(".keys", { recursive: true, mode: 0o700 });
if (!existsSync(KEYS)) writeFileSync(KEYS, JSON.stringify(Object.fromEntries(NAMES.map(n => [n, Mnemonic.fromRandom(12).toString()]))), { mode: 0o600 });
const words: Record<string, string> = JSON.parse(readFileSync(KEYS, "utf8"));

/** A test wallet: its signer (which can spend: tests only) and its watch-only wallet. */
export function wallet(name: string) {
    const signer = new Signer(new Mnemonic(words[name]), network);
    const descriptor = signer.wpkhSlip77Descriptor();
    return { signer, descriptor, wollet: new Wollet(network, descriptor) };
}
/** The confidential descriptor: the wallet's xpub and its master blinding key. It reads every amount, and signs nothing. */
export const descriptorOf = (name: string) => wallet(name).descriptor.toString();

if (import.meta.url === `file://${process.argv[1]}`) {
    const client = network.defaultEsploraClient();
    let companyLbtc = 0n;
    for (const n of NAMES) {
        const { wollet } = wallet(n);
        const update = await client.fullScan(wollet);
        if (update) wollet.applyUpdate(update);
        const balance = new Map(Object.entries(wollet.balance().toJSON() as Record<string, number | string | bigint>).map(([k, v]) => [k, BigInt(v)]));
        const lbtc = balance.get(network.policyAsset().toString()) ?? 0n;
        if (n === "company") companyLbtc = lbtc;
        console.log(`${n.padEnd(9)} ${wollet.address(0).address().toString()}  ${lbtc} sats of L-BTC, ${balance.size} assets`);
    }
    if (companyLbtc < 100_000n) { console.log("\nfund the company's address with test L-BTC (liquidtestnet.com/faucet), then run this again"); process.exit(1); }
    console.log("\nthe company is funded: run the scenario");
}
