/* The test accounts for the shared test on Solana devnet: one Solana key each for the company, a customer and a supplier,
   made here if missing (readable by this user only, never printed). The company pays every fee of the scenario and funds
   the others' own fees from what it holds, so only its address needs devnet SOL: the script prints it and the balance of
   each, and stops while the company holds less than 0.5. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { initializePoseidon, ShieldedKeypair, SigningKey, type Bytes32 } from "@heliuslabs/spr";

const KEYS = ".keys/rings-keys.json", NAMES = ["company", "customer", "supplier"] as const;
mkdirSync(".keys", { recursive: true, mode: 0o700 });
if (!existsSync(KEYS)) {
    const seeds = Object.fromEntries(NAMES.map(n => [n, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")]));
    writeFileSync(KEYS, JSON.stringify(seeds), { mode: 0o600 });
}
await initializePoseidon();
const seeds: Record<string, string> = JSON.parse(readFileSync(KEYS, "utf8"));
/** Adds a test account (the scenario's contractor, new each run) to the keys file, readable by this user only. */
export function addAccount(name: string) {
    seeds[name] = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    writeFileSync(KEYS, JSON.stringify(seeds), { mode: 0o600 });
    return keypair(name);
}
/** A test account's shielded keypair, from its Ed25519 seed (as a Solana keypair file's first 32 bytes). */
export const keypair = (name: string) => ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(Uint8Array.from(Buffer.from(seeds[name], "hex")) as Bytes32));

const DEVNET = "https://api.devnet.solana.com";
const lamports = async (address: string) => {
    const r = await fetch(DEVNET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address] }) });
    return Number((await r.json() as { result: { value: number } }).result.value);
};
if (import.meta.url === `file://${process.argv[1]}`) {
    for (const n of NAMES) {
        const address = String(keypair(n).toSolanaSigner().address);
        console.log(`${n.padEnd(9)} ${address}  ${(await lamports(address)) / 1e9} devnet SOL`);
    }
    const company = String(keypair("company").toSolanaSigner().address);
    if ((await lamports(company)) < 0.5e9) { console.log(`\nfund the company (${company}) with about 1 devnet SOL at faucet.solana.com, then run this again`); process.exit(1); }
    console.log("\nthe company is funded: run the scenario");
}
