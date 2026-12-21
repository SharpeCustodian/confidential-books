/* The shared test's month on Base Sepolia, through Fairblock's live contract and network, with Circle's test USDC. The mnemonic's
   first account is the company: it needs a little Base Sepolia ETH and some 7 test USDC (faucet.circle.com), and sends the
   customer and the supplier what they need. Each opens its confidential account (Fairblock's network takes about 45 seconds
   for each), then:

     the company deposits 5.00                                    public to private   +5.00
     the customer deposits 2.00, and pays the company 1.23 and 0.45   received        +1.23, +0.45
     the company pays the supplier 2.50 and then 1.10             paid       -2.50, -1.10
     the company withdraws 0.40                                    private to public   -0.40
                                                                    the company holds 2.68

   The SDK moves what was received to the available balance where a payment needs it.
       MNEMONIC_FILE=<the test mnemonic> SCENARIO=<file> npx tsx test/scenario.ts
   Each account's homomorphic key is written beside SCENARIO, readable by this user only, never printed. */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Contract, HDNodeWallet, JsonRpcProvider, parseEther, parseUnits } from "ethers";
import { ConfidentialTransferClient } from "@fairblock/stabletrust";

const need = (n: string) => process.env[n] ?? (() => { throw new Error(`set ${n}`); })();
const RPC = "https://sepolia.base.org", CHAIN = 84532, USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const provider = new JsonRpcProvider(RPC), phrase = readFileSync(need("MNEMONIC_FILE"), "utf8").trim(), out = need("SCENARIO");
const wallet = (i: number) => HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/0'/0/${i}`).connect(provider);
const company = wallet(0), customer = wallet(1), supplier = wallet(2);
const client = new ConfidentialTransferClient(RPC, CHAIN);
const as = (x: HDNodeWallet) => x as never;   // the SDK has its own copy of ethers
const usdc = new Contract(USDC, ["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], company);
const of = (x: string) => parseUnits(x, 6);
const steps: { what: string; block: number; tx?: string }[] = [];
async function step(what: string, done: Promise<unknown>) {
    const r = await done as { blockNumber?: number; hash?: string; receipt?: { blockNumber: number; hash: string } } | undefined;
    const block = r?.blockNumber ?? r?.receipt?.blockNumber ?? await provider.getBlockNumber();
    steps.push({ what, block, tx: r?.hash ?? r?.receipt?.hash });
    console.log(`${what}: block ${block}`);
}
const sent = async (p: Promise<{ wait(): Promise<unknown> }>) => (await p).wait();

console.log(`company ${company.address}: ${(await provider.getBalance(company.address)) } wei, ${await usdc.balanceOf(company.address)} USDC units`);
// what the others need, one transaction at a time, and only where they lack it (a run cut short is run again)
for (const [w, eth] of [[customer, "0.0004"], [supplier, "0.0002"]] as const)
    if ((await provider.getBalance(w.address)) < parseEther(eth) / 2n) await step(`fund ${w === customer ? "the customer" : "the supplier"} for gas`, sent(company.sendTransaction({ to: w.address, value: parseEther(eth) })));
if ((await usdc.balanceOf(customer.address)) < of("2.00")) await step("the company sends the customer 2.00 USDC in public", sent(usdc.transfer(customer.address, of("2.00"))));
const keys: Record<string, string> = {};
for (const [name, w] of [["company", company], ["customer", customer], ["supplier", supplier]] as const) {
    const k = await client.ensureAccount(as(w)) as { privateKey: string };
    keys[name] = k.privateKey;
    await step(`the ${name} opens its confidential account`, Promise.resolve(undefined));
}

// the month
await step("the company deposits 5.00", client.confidentialDeposit(as(company), USDC, of("5.00")));
await step("the customer deposits 2.00", client.confidentialDeposit(as(customer), USDC, of("2.00")));
await step("the customer pays the company 1.23", client.confidentialTransfer(as(customer), company.address, USDC, of("1.23")));
await step("the customer pays the company 0.45", client.confidentialTransfer(as(customer), company.address, USDC, of("0.45")));
await step("the company pays the supplier 2.50", client.confidentialTransfer(as(company), supplier.address, USDC, of("2.50")));
await step("the company pays the supplier 1.10", client.confidentialTransfer(as(company), supplier.address, USDC, of("1.10")));
await step("the company withdraws 0.40", client.withdraw(as(company), USDC, Number(of("0.40"))));

for (const [name, k] of Object.entries(keys)) writeFileSync(join(dirname(out), `fairblock-${name}.key`), k, { mode: 0o600 });
writeFileSync(out, JSON.stringify({ chain: CHAIN, token: USDC, contract: "0xb6cdAE7ccfEE03e351694c63436D5c5c073aEF84",
    accounts: { company: company.address, customer: customer.address, supplier: supplier.address }, steps }, null, 2) + "\n");
console.log(`\n${steps.length} steps, written to ${out}`);
