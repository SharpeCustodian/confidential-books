/* The shared test's month on Aptos devnet, through Aptos's own confidential asset module, in APT (8 decimals): the one asset
   mainnet allows today. The three accounts register their confidential balances before the month; then:

     the company deposits 2 APT into its confidential balance                     public to private    +2.00000000
     the customer deposits 1 APT into its own, then pays the company 0.12345678   received             +0.12345678
     the customer pays the company 0.0777 confidentially                          received             +0.07770000
     the company pays the supplier 0.25 and then 0.31005 confidentially           paid      -0.25000000, -0.31005000
     the company withdraws 0.04 to its own public balance                         private to public    -0.04000000
     the company withdraws 0.0099 to the supplier's public balance                paid                 -0.00990000
                                                                                     the company holds 1.59120678

   After the month the supplier replaces its decryption key (rolling its pending balance over first, as replacing needs), and
   the company pays it 0.01 under the new one: its old key reads nothing of that. Pending balances are rolled over where a
   payment needs them. Run test/setup.ts first. What was done is written to
   .keys/month.json after each step, for test/conformance.ts; a month cut short goes on from there when run again (delete the file
   to start one anew). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ConfidentialAsset } from "@aptos-labs/confidential-assets";
import { account, addressOf, APT, aptos } from "./setup.js";

const ca = new ConfidentialAsset({ config: aptos.config });
// the steps done so far, kept after each, so that a month a rate limit stopped goes on from where it was
const MONTH = ".keys/month.json";
const steps: { what: string; version: string; timestamp: string }[] = existsSync(MONTH) ? JSON.parse(readFileSync(MONTH, "utf8")).steps : [];
type Done = { version: string; timestamp?: string };
async function step(what: string, done: () => Promise<Done | Done[]>) {
    if (steps.some(x => x.what === what)) return;
    const result = await done(), last = (Array.isArray(result) ? result[result.length - 1] : result) as { version: string; timestamp: string };
    steps.push({ what, version: last.version, timestamp: last.timestamp });
    writeFileSync(MONTH, JSON.stringify({ chain: (await aptos.getLedgerInfo()).chain_id, steps }, null, 2) + "\n", { mode: 0o600 });
    console.log(`${what}: version ${last.version}`);
}
const company = account("company"), customer = account("customer"), supplier = account("supplier");

for (const [name, a] of [["company", company], ["customer", customer], ["supplier", supplier]] as const)
    if (!(await ca.hasUserRegistered({ accountAddress: a.signer.accountAddress, tokenAddress: APT })))
        await step(`the ${name} registers`, () => ca.registerBalance({ signer: a.signer, tokenAddress: APT, decryptionKey: a.dk }));

await step("the company deposits 2", () => ca.deposit({ signer: company.signer, tokenAddress: APT, amount: 200_000_000n }));
await step("the customer deposits 1", () => ca.deposit({ signer: customer.signer, tokenAddress: APT, amount: 100_000_000n }));
await step("the customer rolls its pending balance over", () => ca.rolloverPendingBalance({ signer: customer.signer, tokenAddress: APT, senderDecryptionKey: customer.dk }));
await step("the customer pays the company 0.12345678", () => ca.transfer({ signer: customer.signer, tokenAddress: APT, amount: 12_345_678n, senderDecryptionKey: customer.dk, recipient: addressOf("company") }));
await step("the customer pays the company 0.0777", () => ca.transfer({ signer: customer.signer, tokenAddress: APT, amount: 7_770_000n, senderDecryptionKey: customer.dk, recipient: addressOf("company") }));
await step("the company rolls its pending balance over", () => ca.rolloverPendingBalance({ signer: company.signer, tokenAddress: APT, senderDecryptionKey: company.dk }));
await step("the company pays the supplier 0.25", () => ca.transfer({ signer: company.signer, tokenAddress: APT, amount: 25_000_000n, senderDecryptionKey: company.dk, recipient: addressOf("supplier") }));
await step("the company pays the supplier 0.31005", () => ca.transfer({ signer: company.signer, tokenAddress: APT, amount: 31_005_000n, senderDecryptionKey: company.dk, recipient: addressOf("supplier") }));
await step("the company withdraws 0.04 to its public balance", () => ca.withdraw({ signer: company.signer, tokenAddress: APT, amount: 4_000_000n, senderDecryptionKey: company.dk }));
await step("the company withdraws 0.0099 to the supplier", () => ca.withdraw({ signer: company.signer, tokenAddress: APT, amount: 990_000n, senderDecryptionKey: company.dk, recipient: addressOf("supplier") }));

// after the month: the supplier replaces its key, and is paid under the new one
const replacement = account("supplier", "dk2");
await step("the supplier rolls its pending balance over", () => ca.rolloverPendingBalance({ signer: supplier.signer, tokenAddress: APT, senderDecryptionKey: supplier.dk }));
// the SDK's own rotateEncryptionKey rolls the pending balance over and pauses incoming transfers in one call, which the module
// refuses when nothing is pending: the pause, the replacement and the resumption are sent here one by one
const paused = (on: boolean) => async () => {
    const t = await aptos.transaction.build.simple({ sender: supplier.signer.accountAddress, data: { function: "0x1::confidential_asset::set_incoming_transfers_paused", functionArguments: [APT, on] } });
    return aptos.waitForTransaction({ transactionHash: (await aptos.signAndSubmitTransaction({ signer: supplier.signer, transaction: t })).hash, options: { checkSuccess: true } });
};
await step("the supplier pauses incoming transfers", paused(true));
await step("the supplier replaces its key", async () => {
    const t = await ca.transaction.rotateEncryptionKey({ sender: supplier.signer.accountAddress, tokenAddress: APT, senderDecryptionKey: supplier.dk, newSenderDecryptionKey: replacement.dk });
    return aptos.waitForTransaction({ transactionHash: (await aptos.signAndSubmitTransaction({ signer: supplier.signer, transaction: t })).hash, options: { checkSuccess: true } });
});
await step("the supplier resumes incoming transfers", paused(false));
await step("the company pays the supplier 0.01 under its new key", () => ca.transfer({ signer: company.signer, tokenAddress: APT, amount: 1_000_000n, senderDecryptionKey: company.dk, recipient: addressOf("supplier") }));

console.log(`\n${steps.length} steps on aptos:${(await aptos.getLedgerInfo()).chain_id}, written to ${MONTH}`);
