/* Fluidkey, the shared test on a LOCAL FORK of Ethereum mainnet, against the real Safe 1.3.0 factory. The owner's keys
   come from Fluidkey's own kit (a signed message from the owner's wallet, as the app does; that wallet is the grant's
   account); payments go to the owner's counterfactual Safes. Checks: the reader's derivation equals the kit's for the first 25
   accounts. Then, through the front door, holding the viewing private key and the spending public key, under a grant the
   owner signed: the owner's month (payments to accounts 0 and 2, account 1 left unused, a stranger's ignored; a payment out
   of a deployed Safe to a vendor; a move between two of the owner's Safes; each read twice; balance 1,150); material
   that is not the grant's refused; a stranger's keys refused under the owner's name, with the owner's statement for its
   own keys or with the stranger's signature; and a grant that a contract wallet signs (EIP-1271) read.   npx tsx test/fluidkey.ts */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Contract, ContractFactory, Interface, Signature, SigningKey, Wallet, getAddress, parseUnits } from "ethers";
import { secp256k1 } from "@noble/curves/secp256k1";
import { privateKeyToAccount } from "viem/accounts";
import { extractViewingPrivateKeyNode, generateEphemeralPrivateKey, generateKeysFromSignature, generateStealthAddresses, generateStealthPrivateKey,
    predictStealthSafeAddressWithBytecode } from "@fluidkey/stealth-account-kit";
import { generateFluidkeyMessage } from "@fluidkey/stealth-account-kit/lib/utils/generateFluidkeyMessage.js";
import { fluidkeyAccounts, SAFE } from "../src/fluidkey.js";
import { toBytes, toHex } from "../src/keys.js";
import { statementText, type Grant } from "../../core/spec.js";
import { conform, fork, grant, material } from "./fork.js";

const f = await fork();
try {
    // the owner's keys, made the way the Fluidkey app makes them: a signature over its key message from the owner's
    // wallet, which is the grant's account
    const keysOf = async () => {
        const w = privateKeyToAccount(Wallet.createRandom().privateKey as `0x${string}`);
        const { message } = generateFluidkeyMessage({ pin: "0000", address: w.address });
        return { ...generateKeysFromSignature(await w.signMessage({ message })), wallet: w.address, sign: (text: string) => w.signMessage({ message: text }) };
    };
    const owner = await keysOf(), stranger = await keysOf();
    const spendPub = (k: typeof owner) => toBytes(privateKeyToAccount(k.spendingPrivateKey).publicKey);

    // 1. the reader's derivation is the kit's
    const kitNode = extractViewingPrivateKeyNode(owner.viewingPrivateKey, 0);
    const ours = fluidkeyAccounts(toBytes(owner.viewingPrivateKey), spendPub(owner), 0, 25);
    for (const a of ours) {
        const { ephemeralPrivateKey } = generateEphemeralPrivateKey({ viewingPrivateKeyNode: kitNode, nonce: BigInt(a.nonce), chainId: 0 });
        const { stealthAddresses } = generateStealthAddresses({ spendingPublicKeys: [privateKeyToAccount(owner.spendingPrivateKey).publicKey], ephemeralPrivateKey });
        const { stealthSafeAddress } = predictStealthSafeAddressWithBytecode({ threshold: 1, stealthAddresses, safeVersion: "1.3.0", safeProxyBytecode: SAFE.proxyCreationCode as `0x${string}`, useDefaultAddress: true });
        assert.equal(a.signer.toLowerCase(), stealthAddresses[0].toLowerCase(), `signer ${a.nonce}`);
        assert.equal(a.safe.toLowerCase(), stealthSafeAddress.toLowerCase(), `Safe ${a.nonce}`);
    }
    console.log("✓ derivation: the first 25 accounts (signer and Safe) equal those of Fluidkey's kit");

    const { payer, usd } = f, USD = await usd.getAddress();
    const strangerSafe = fluidkeyAccounts(toBytes(stranger.viewingPrivateKey), spendPub(stranger), 0, 1)[0].safe;
    const [S0, , S2] = ours, vendor = Wallet.createRandom().address;

    await (await usd.transfer(S0.safe, parseUnits("1000", 6))).wait();
    await (await usd.transfer(S2.safe, parseUnits("400", 6))).wait();
    await (await usd.transfer(strangerSafe, parseUnits("300", 6))).wait();

    // the owner deploys Safe 0 and signs two transactions with its one-time key; anyone may relay them (here, the payer)
    const SETUP = new Interface(["function setup(address[],uint256,address,bytes,address,address,uint256,address)"]);
    const factory = new Contract(SAFE.factory, ["function createProxyWithNonce(address,bytes,uint256) returns (address)"], payer);
    await (await factory.createProxyWithNonce(SAFE.singleton, SETUP.encodeFunctionData("setup", [[S0.signer], 1, getAddress("0x" + "0".repeat(40)), "0x", SAFE.fallbackHandler, getAddress("0x" + "0".repeat(40)), 0, getAddress("0x" + "0".repeat(40))]), 0)).wait();
    const safe = new Contract(S0.safe, ["function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
        "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)", "function nonce() view returns (uint256)"], payer);
    const { stealthPrivateKey } = generateStealthPrivateKey({ spendingPrivateKey: owner.spendingPrivateKey,
        ephemeralPublicKey: privateKeyToAccount(generateEphemeralPrivateKey({ viewingPrivateKeyNode: kitNode, nonce: 0n, chainId: 0 }).ephemeralPrivateKey).publicKey });
    const signer = new SigningKey(stealthPrivateKey);
    assert.equal(new Wallet(stealthPrivateKey).address, getAddress(S0.signer), "the owner's one-time key signs for Safe 0");
    const ERC20 = new Interface(["function transfer(address,uint256) returns (bool)"]);
    const exec = async (to: string, amount: string) => {
        const data = ERC20.encodeFunctionData("transfer", [to, parseUnits(amount, 6)]), Z = getAddress("0x" + "0".repeat(40));
        const h = await safe.getTransactionHash(USD, 0, data, 0, 0, 0, 0, Z, Z, await safe.nonce());
        await (await safe.execTransaction(USD, 0, data, 0, 0, 0, 0, Z, Z, Signature.from(signer.sign(h)).serialized)).wait();
    };
    const mid = await f.later();
    await exec(vendor, "250");
    await exec(S2.safe, "100");

    // a contract wallet of the owner's, which answers for any signature its owner made (EIP-1271)
    const art = JSON.parse(readFileSync(new URL("./contracts/out/OwnedWallet.sol/OwnedWallet.json", import.meta.url), "utf8"));
    const wallet = await (await new ContractFactory(art.abi, art.bytecode.object, payer).deploy(owner.wallet)).waitForDeployment();

    const assets = [`eip155:1/erc20:${USD}`], settings = { gap: 5 };
    const keys = (name: string, k: typeof owner) => material(f, name, `${k.viewingPrivateKey}\n${toHex(secp256k1.getPublicKey(toBytes(k.spendingPrivateKey), true))}\n`);
    const key = keys("owner.keys", owner), other = keys("stranger.keys", stranger);
    const signed = async (id: string, address: string, fingerprint: string, by: typeof owner, statement?: string, from = f.start) => {
        const g = grant(id, "fluidkey-viewing-key", `eip155:1:${address}`, assets, fingerprint, from);
        return { ...g, statement: statement ?? await by.sign(statementText(g as Grant)) };
    };
    const mine = await signed("fluidkey-month", owner.wallet, key.fingerprint, owner);
    const month = { movements: [["received", "1000.000000"], ["received", "400.000000"], ["paid", "-250.000000"], ["to own account", "-100.000000"], ["from own account", "100.000000"]], closing: "1150.000000" };
    process.exit(conform(f, [
        { name: "the owner's month: payments to accounts 0 and 2, one out of a deployed Safe, one between its own Safes", grant: mine, material: key.file, settings, expect: month },
        { name: "a grant that begins after the owner was paid: what its Safes spend since, and their whole balance", grant: await signed("fluidkey-mid", owner.wallet, key.fingerprint, owner, undefined, mid),
          material: key.file, settings, expect: { movements: [["paid", "-250.000000"], ["to own account", "-100.000000"], ["from own account", "100.000000"]], closing: "1150.000000" } },
        { name: "material that is not the grant's", grant: mine, material: other.file, settings, expect: { error: "material-refused" } },
        { name: "a stranger's keys under the owner's name, with the statement the owner made for its own keys",
          grant: await signed("fluidkey-month", owner.wallet, other.fingerprint, owner, mine.statement), material: other.file, settings, expect: { error: "material-refused" } },
        { name: "a stranger's keys under the owner's name, signed by the stranger", grant: await signed("fluidkey-stranger", owner.wallet, other.fingerprint, stranger), material: other.file, settings,
          expect: { error: "material-refused" } },
        { name: "the owner's month, signed for by its contract wallet", grant: await signed("fluidkey-1271", await wallet.getAddress(), key.fingerprint, owner), material: key.file, settings, expect: month },
        { name: "a contract wallet that refuses the signature", grant: await signed("fluidkey-1271-stranger", await wallet.getAddress(), other.fingerprint, stranger), material: other.file, settings,
          expect: { error: "material-refused" } },
    ]));
} finally { f.anvil.kill(); }
