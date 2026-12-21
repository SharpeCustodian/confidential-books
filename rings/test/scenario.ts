/* The shared test's month on Solana devnet, through Helius's live programs, indexer and prover. A test token (6 decimals) of
   the company's own making, made private-capable; the company, a customer and a supplier each register a private wallet; then:

     the company moves 50,000 of its public balance into its private one             public to private   +50,000.00
     the customer moves 5,000 into its own, and pays the company 1,234.56 privately    received            +1,234.56
     the customer pays 777.77 into the company's private balance from its public one   received (public)     +777.77
     the company pays the supplier 2,500 and then 3,100.50 privately                   paid       -2,500.00, -3,100.50
     the company takes 400 back to its public balance                                  private to public     -400.00
     the company pays 99.99 from its private balance to the supplier's public account  paid                  -99.99
                                                                                          the company holds 45,911.84

   After the month a contractor, new each run, registers; the company pays it 1,000 privately; it replaces its viewing key in the
   registry (another wallet's, the same signing and nullifier keys); and the company pays it 2,000 under the new key, which its
   derivation seed does not give.

   Run test/setup.ts first (the company needs about 1 devnet SOL). What was done is written to .keys/month.json, for
   test/conformance.ts. HELIUS_DEVNET is a Helius devnet RPC with its key, never printed. */
import { writeFileSync } from "node:fs";
import { createSprClient, LocalShieldedKeys, MergeEncryptionScheme, SHIELDED_POOL_PROGRAM_ID, Wallet, syncWallet, type ShieldedKeypair } from "@heliuslabs/spr";
import { LocalKeys, SignedTeePolicy } from "@heliuslabs/spr/client";
import { getCreateSplInterfaceInstructionAsync, getRegisterInstructionAsync, getSetMergeEncryptionInstructionAsync } from "@heliuslabs/spr/instructions";
import { DepositAsset, TransactWithdrawal, depositInstruction, transactInstruction } from "@heliuslabs/spr/interface";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo, WithdrawalTarget } from "@heliuslabs/spr/transaction";
import { buildKeyUpdateTransaction, isWalletRegistered } from "@heliuslabs/spr/wallet";
import { ShieldedAddress, ShieldedKeypair as Keypair, SigningKey } from "@heliuslabs/spr";
import { getCreateAccountInstruction, getTransferSolInstruction } from "@solana-program/system";
import { TOKEN_PROGRAM_ADDRESS, getInitializeAccount3Instruction, getInitializeMint2Instruction, getMintSize, getMintToInstruction, getTokenSize } from "@solana-program/token";
import {
    appendTransactionMessageInstructions, assertIsTransactionWithBlockhashLifetime, createTransactionMessage, generateKeyPairSigner, getAddressEncoder,
    getProgramDerivedAddress, getSignatureFromTransaction, pipe, sendTransactionWithoutConfirmingFactory, setTransactionMessageConfig,
    setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
    type Address, type Instruction, type TransactionSigner,
} from "@solana/kit";
import { addAccount, keypair } from "./setup.js";

const HELIUS = process.env.HELIUS_DEVNET ?? (() => { throw new Error("set HELIUS_DEVNET to a Helius devnet RPC with its key"); })();
const client = await createSprClient({ solanaRpcUrl: HELIUS, proverTee: SignedTeePolicy.forNetwork("devnet") });
const company = keypair("company"), customer = keypair("customer"), supplier = keypair("supplier");
const signer = (k: ShieldedKeypair) => k.toSolanaSigner();
const D = 1_000_000n, of = (x: number) => BigInt(Math.round(x * 100)) * (D / 100n);   // amounts in the token's 6 decimals
const steps: { what: string; signature: string; slot: string }[] = [];

/** Sends instructions as one transaction, paid by `payer`, and waits until Solana has confirmed it. */
async function send(payer: TransactionSigner, instructions: readonly Instruction[], what: string) {
    const { value: lifetime } = await client.solanaRpc.getLatestBlockhash().send();
    const signed = await signTransactionMessageWithSigners(pipe(createTransactionMessage({ version: 1 }),
        m => setTransactionMessageFeePayerSigner(payer, m), m => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        m => setTransactionMessageConfig({ computeUnitLimit: 450_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, m),
        m => appendTransactionMessageInstructions(instructions, m)));
    assertIsTransactionWithBlockhashLifetime(signed);
    await sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })(signed, { commitment: "confirmed" });
    const signature = getSignatureFromTransaction(signed), slot = await client.confirmTransaction(signature);
    steps.push({ what, signature, slot: String(slot) });
    console.log(`${what}: ${signature}`);
    return slot;
}

/** What one of the accounts holds privately now, as the indexer has it at `slot` or later. */
async function holding(k: ShieldedKeypair, mint: Address, slot: bigint) {
    const wallet = new Wallet({ identity: k.shieldedAddress(), registry: new AssetRegistry() });
    await syncWallet({ wallet, keys: LocalShieldedKeys.fromKeypair(k), client, config: { requireSlot: slot } });
    return { wallet, balance: wallet.balance(mint) };
}

/** A private payment, or a withdrawal to a public token account, from `from`'s private balance. */
async function spend(from: ShieldedKeypair, mint: Address, amount: bigint, slot: bigint, to: { private: ShieldedKeypair | ShieldedAddress } | { publicAccount: Address }, what: string) {
    const { wallet, balance } = await holding(from, mint, slot);
    const chosen = [...balance.utxos].sort((a, b) => Number(b.amount - a.amount));
    let sum = 0n; const inputs = chosen.filter(u => sum < amount && (sum += u.amount, true));
    if (sum < amount) throw new Error(`${what}: the private balance holds ${sum}, less than ${amount}`);
    const t = new ConfidentialTransfer(from.shieldedAddress(), inputs.map(u => ProofInputUtxo.fromKeypair(u, from)), signer(from).address);
    const [iface, bump] = await getProgramDerivedAddress({ programAddress: SHIELDED_POOL_PROGRAM_ID, seeds: [new TextEncoder().encode("spl_asset_vault"), getAddressEncoder().encode(mint)] });
    if ("private" in to) t.send(to.private instanceof ShieldedAddress ? to.private : to.private.shieldedAddress(), mint, amount);
    else t.withdraw(mint, amount, WithdrawalTarget.spl({ recipientTokenAccount: to.publicAccount, splTokenInterface: iface, splInterfaceBump: bump }));
    const data = await client.proveTransact(t.sign(from, wallet.registry), LocalKeys.fromKeypair(from, client.proofService));
    const ix = await transactInstruction({ payer: signer(from), ownerSigners: [signer(from)], inputTree: client.tree, outputTree: client.tree, data,
        ...("publicAccount" in to ? { withdrawal: TransactWithdrawal.spl({ mint, splTokenInterface: iface, recipientTokenAccount: to.publicAccount, tokenProgram: TOKEN_PROGRAM_ADDRESS }) } : {}) });
    return send(signer(from), [ix], what);
}

/** A deposit from `payer`'s public token account into `to`'s private balance. */
const deposit = async (payer: ShieldedKeypair, source: Address, to: ShieldedKeypair, mint: Address, amount: bigint, what: string) =>
    send(signer(payer), [await depositInstruction({ tree: client.tree, depositor: signer(payer), deposits: [{ asset: DepositAsset.spl({ mint, sourceTokenAccount: source, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
        viewTag: to.shieldedAddress().confidentialViewTag(), recipientOwnerHash: to.shieldedAddress().ownerHash(), amount }] })], what);

// the others' fees, from the company's devnet SOL
await send(signer(company), [getTransferSolInstruction({ source: signer(company), destination: signer(customer).address, amount: 80_000_000n }),
    getTransferSolInstruction({ source: signer(company), destination: signer(supplier).address, amount: 50_000_000n })], "fund the customer and the supplier");

// each registers a private wallet, so that it can be paid privately (once: a second run finds them registered)
for (const k of [company, customer, supplier]) if (!await isWalletRegistered({ rpc: client, owner: signer(k).address }))
    await send(signer(k), [await getRegisterInstructionAsync({ owner: signer(k), nullifierPublicKey: k.shieldedAddress().nullifierPublicKey, viewingPublicKey: k.shieldedAddress().viewingPublicKey.toBytes() }),
        await getSetMergeEncryptionInstructionAsync({ owner: signer(k), scheme: MergeEncryptionScheme.PoseidonCtrV1 })], "register a private wallet");

// the test token, a public account of it for each, and what the company and the customer start with
const mint = await generateKeyPairSigner(), accounts = { company: await generateKeyPairSigner(), customer: await generateKeyPairSigner(), supplier: await generateKeyPairSigner() };
const rent = async (size: number) => client.solanaRpc.getMinimumBalanceForRentExemption(BigInt(size)).send();
const owners = { company, customer, supplier } as const;
await send(signer(company), [
    getCreateAccountInstruction({ payer: signer(company), newAccount: mint, lamports: await rent(getMintSize()), space: getMintSize(), programAddress: TOKEN_PROGRAM_ADDRESS }),
    getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: signer(company).address, freezeAuthority: null }),
    ...(await Promise.all(Object.entries(accounts).map(async ([n, a]) => [
        getCreateAccountInstruction({ payer: signer(company), newAccount: a, lamports: await rent(getTokenSize()), space: getTokenSize(), programAddress: TOKEN_PROGRAM_ADDRESS }),
        getInitializeAccount3Instruction({ account: a.address, mint: mint.address, owner: signer(owners[n as keyof typeof owners]).address })]))).flat(),
    getMintToInstruction({ mint: mint.address, token: accounts.company.address, mintAuthority: signer(company), amount: of(100_000) }),
    getMintToInstruction({ mint: mint.address, token: accounts.customer.address, mintAuthority: signer(company), amount: of(10_000) }),
], "the test token, its accounts, and what the company and the customer start with");
await send(signer(company), [await getCreateSplInterfaceInstructionAsync({ authority: signer(company), mint: mint.address, tokenProgram: TOKEN_PROGRAM_ADDRESS })], "make the token private-capable");

// the month
let slot = await deposit(company, accounts.company.address, company, mint.address, of(50_000), "the company moves 50,000 into its private balance");
slot = await deposit(customer, accounts.customer.address, customer, mint.address, of(5_000), "the customer moves 5,000 into its private balance");
slot = await spend(customer, mint.address, of(1_234.56), slot, { private: company }, "the customer pays the company 1,234.56 privately");
slot = await deposit(customer, accounts.customer.address, company, mint.address, of(777.77), "the customer pays 777.77 into the company's private balance from its public one");
slot = await spend(company, mint.address, of(2_500), slot, { private: supplier }, "the company pays the supplier 2,500 privately");
slot = await spend(company, mint.address, of(3_100.50), slot, { private: supplier }, "the company pays the supplier 3,100.50 privately");
slot = await spend(company, mint.address, of(400), slot, { publicAccount: accounts.company.address }, "the company takes 400 back to its public balance");
slot = await spend(company, mint.address, of(99.99), slot, { publicAccount: accounts.supplier.address }, "the company pays 99.99 to the supplier's public account");

const held = (await holding(company, mint.address, slot)).balance.amount;

// after the month: the contractor, paid before and after it replaces its viewing key
const contractor = addAccount("contractor");
await send(signer(company), [getTransferSolInstruction({ source: signer(company), destination: signer(contractor).address, amount: 20_000_000n })], "fund the contractor");
await send(signer(contractor), [await getRegisterInstructionAsync({ owner: signer(contractor), nullifierPublicKey: contractor.shieldedAddress().nullifierPublicKey, viewingPublicKey: contractor.shieldedAddress().viewingPublicKey.toBytes() }),
    await getSetMergeEncryptionInstructionAsync({ owner: signer(contractor), scheme: MergeEncryptionScheme.PoseidonCtrV1 })], "the contractor registers a private wallet");
slot = await spend(company, mint.address, of(1_000), slot, { private: contractor }, "the company pays the contractor 1,000 privately");
const another = Keypair.fromKeypair(SigningKey.fromEd25519Bytes(crypto.getRandomValues(new Uint8Array(32)) as never));
const replaced = ShieldedAddress.fromPublicKeys(contractor.shieldedAddress().signingPublicKey, contractor.shieldedAddress().nullifierPublicKey, another.shieldedAddress().viewingPublicKey);
{
    const unsigned = await buildKeyUpdateTransaction({ client: client as never, owner: signer(contractor).address, address: replaced });
    if (!unsigned) throw new Error("the registry already holds the new key");
    const [signatures] = await (signer(contractor) as unknown as { signTransactions(t: unknown[]): Promise<Record<string, unknown>[]> }).signTransactions([unsigned]);
    const signed = { ...unsigned, signatures: { ...unsigned.signatures, ...signatures } };
    await sendTransactionWithoutConfirmingFactory({ rpc: client.solanaRpc })(signed as never, { commitment: "confirmed" });
    const signature = getSignatureFromTransaction(signed as never);
    steps.push({ what: "the contractor replaces its viewing key", signature, slot: String(await client.confirmTransaction(signature)) });
    console.log(`the contractor replaces its viewing key: ${signature}`);
}
slot = await spend(company, mint.address, of(2_000), slot, { private: replaced }, "the company pays the contractor 2,000 under its new key");
writeFileSync(".keys/month.json", JSON.stringify({ mint: mint.address, accounts: Object.fromEntries(Object.entries(accounts).map(([n, a]) => [n, a.address])), steps, held: String(held) }, null, 2), { mode: 0o600 });
console.log(`\nthe company holds ${Number(held) / 1e6} privately (45,911.84 expected)`);
