/* The test accounts for the shared test on Aptos devnet: a company, a customer and a supplier, each an Ed25519 account key and
   a decryption key made here if missing (in .keys, readable by this user only, never printed), funded from devnet's faucet where
   they hold less than 6 APT (the SDK reserves up to 2 APT of gas a transaction). Devnet is wiped from time to time: an account is then funded again, as new. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Account, Aptos, AptosConfig, Ed25519PrivateKey, Network } from "@aptos-labs/ts-sdk";
import { TwistedEd25519PrivateKey } from "@aptos-labs/confidential-assets";

const KEYS = ".keys/aptos-keys.json", NAMES = ["company", "customer", "supplier"] as const;
export const aptos = new Aptos(new AptosConfig({ network: Network.DEVNET }));
export const INDEXER = "https://api.devnet.aptoslabs.com/v1/graphql", NODE = "https://fullnode.devnet.aptoslabs.com/v1";
export const APT = "0x000000000000000000000000000000000000000000000000000000000000000a";
mkdirSync(".keys", { recursive: true, mode: 0o700 });
if (!existsSync(KEYS)) writeFileSync(KEYS, JSON.stringify(Object.fromEntries(NAMES.map(n => [n, {
    account: Buffer.from(Ed25519PrivateKey.generate().toUint8Array()).toString("hex"),
    dk: Buffer.from(TwistedEd25519PrivateKey.generate().toUint8Array()).toString("hex") }]))), { mode: 0o600 });
const keys: Record<string, { account: string; dk: string }> = JSON.parse(readFileSync(KEYS, "utf8"));

/** A test account (its signing key can spend: tests only) and a decryption key of its: the first, or another made when asked for. */
export function account(name: string, which: "dk" | "dk2" = "dk") {
    const k = keys[name] as Record<string, string>;
    if (!k[which]) { k[which] = Buffer.from(TwistedEd25519PrivateKey.generate().toUint8Array()).toString("hex"); writeFileSync(KEYS, JSON.stringify(keys), { mode: 0o600 }); }
    return { signer: Account.fromPrivateKey({ privateKey: new Ed25519PrivateKey(k.account) }), dk: new TwistedEd25519PrivateKey(k[which]), dkHex: k[which], keyHex: k.account };
}
export const addressOf = (name: string) => account(name).signer.accountAddress.toStringLong();
/** An account's public APT, from the fullnode (the indexer's anonymous allowance is small). */
export const aptOf = async (address: string) => Number((await aptos.view<[string]>({ payload: { function: "0x1::coin::balance", typeArguments: ["0x1::aptos_coin::AptosCoin"], functionArguments: [address] } }).catch(() => ["0"]))[0]);

if (import.meta.url === `file://${process.argv[1]}`) {
    for (const n of NAMES) {
        const address = account(n).signer.accountAddress;
        let apt = await aptOf(address.toStringLong());
        while (apt < 600_000_000) { await aptos.fundAccount({ accountAddress: address, amount: 100_000_000, options: { waitForIndexer: false } }); apt = await aptOf(address.toStringLong()); }
        console.log(`${n.padEnd(9)} ${address.toStringLong()}  ${apt / 1e8} APT`);
    }
}
