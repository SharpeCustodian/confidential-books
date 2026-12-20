/* Umbra Cash, the shared test on a LOCAL FORK of Ethereum mainnet, against the real Umbra contract and its real key
   registry. The owner publishes its keys in Umbra's registry from an address of its own (the grant's account). Payments
   are made with umbra-js (ScopeLift's own library): a token payment and an ETH payment to the owner, one to a stranger;
   the owner withdraws the token payment straight to a vendor, with the one-time key only it can make. Every random number
   the reader recovers must equal the one umbra-js decrypts. Then, through the front door: the owner's month (the token in
   and out, the ETH in, each read twice), the grant's assets limiting the read to the token, and a stranger's viewing key
   refused.   npx tsx test/umbra.ts */
import assert from "node:assert/strict";
import { Contract, Wallet, getAddress, parseEther, parseUnits } from "ethers";
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import { KeyPair, RandomNumber } from "@umbracash/umbra-js";
import { openRandom, UMBRA } from "../src/umbra.js";
import { UMBRA_REGISTRY } from "../src/registry.js";
import { toHex } from "../src/keys.js";
import { conform, fork, grant, keep, material } from "./fork.js";

const f = await fork();
try {
    const { p, payer, usd } = f;
    const umbra = new Contract(UMBRA, ["function sendToken(address,address,uint256,bytes32,bytes32) payable", "function sendEth(address,uint256,bytes32,bytes32) payable",
        "function withdrawToken(address,address)", "function toll() view returns (uint256)"], payer);
    const toll = await umbra.toll();
    const keys = () => { const s = secp256k1.utils.randomPrivateKey(), v = secp256k1.utils.randomPrivateKey(); return { s, v, S: toHex(secp256k1.getPublicKey(s, false)), V: toHex(secp256k1.getPublicKey(v, false)) }; };
    const owner = keys(), stranger = keys(), vendor = Wallet.createRandom().address;

    // the owner publishes its keys in Umbra's real registry, from an address of its own
    const registrant = Wallet.createRandom().connect(p);
    await f.fund(registrant.address, "0x16345785D8A0000");
    const parts = (priv: Uint8Array) => { const c = secp256k1.getPublicKey(priv, true); return [BigInt(c[0]), BigInt(toHex(c.subarray(1)))]; };
    await (await new Contract(UMBRA_REGISTRY, ["function setStealthKeys(uint256,uint256,uint256,uint256)"], registrant)
        .setStealthKeys(...parts(owner.s), ...parts(owner.v))).wait();

    const prepare = (k: ReturnType<typeof keys>) => {
        const rn = new RandomNumber(), enc = new KeyPair(k.V).encrypt(rn);
        return { rn, stealth: new KeyPair(k.S).mulPublicKeyToAddress(rn), pkx: KeyPair.compressPublicKey(enc.ephemeralPublicKey).pubKeyXCoordinate, ciphertext: enc.ciphertext };
    };
    await (await (new Contract(await usd.getAddress(), ["function approve(address,uint256) returns (bool)"], payer)).approve(UMBRA, parseUnits("5000", 6))).wait();
    const A = prepare(owner), B = prepare(owner), S = { ...prepare(stranger), ephemeral: secp256k1.utils.randomPrivateKey() };
    for (const x of [A, B]) assert.equal(openRandom(owner.v, x.pkx, x.ciphertext), BigInt(x.rn.asHex), "the reader's random number is the one umbra-js made");
    // a stranger's payments whose announcements are none: an x that no point of the curve has, and a random number of zero
    const zero = toHex(sha256(secp256k1.getSharedSecret(S.ephemeral, owner.V.slice(2), true).slice(1)));
    for (const [pkx, ciphertext] of [["0x" + "ff".repeat(32), A.ciphertext], [toHex(secp256k1.getPublicKey(S.ephemeral, true).slice(1)), zero]]) await (await umbra.sendToken(Wallet.createRandom().address, await usd.getAddress(), 1n, pkx, ciphertext, { value: toll })).wait();
    await (await umbra.sendToken(A.stealth, await usd.getAddress(), parseUnits("1250", 6), A.pkx, A.ciphertext, { value: toll })).wait();
    await (await umbra.sendEth(B.stealth, toll, B.pkx, B.ciphertext, { value: parseEther("0.5") + toll })).wait();
    await (await umbra.sendToken(S.stealth, await usd.getAddress(), parseUnits("300", 6), S.pkx, S.ciphertext, { value: toll })).wait();
    // the owner withdraws A's tokens straight to a vendor, with the one-time key only the owner can make
    const walletA = new Wallet("0x" + ((BigInt(toHex(owner.s)) * BigInt(A.rn.asHex)) % secp256k1.CURVE.n).toString(16).padStart(64, "0"), p);
    assert.equal(walletA.address, getAddress(A.stealth), "the owner's derived key controls the one-time address");
    await f.fund(walletA.address, "0x16345785D8A0000");
    const mid = await f.later();
    await (await (umbra.connect(walletA) as Contract).withdrawToken(vendor, await usd.getAddress())).wait();
    console.log("✓ the reader's random numbers are umbra-js's; the owner's derived key controls its address");

    const account = `eip155:1:${registrant.address}`, token = `eip155:1/erc20:${await usd.getAddress()}`;
    const key = material(f, "owner.vk", toHex(owner.v)), other = material(f, "stranger.vk", toHex(stranger.v));
    // the owner is new on this fork: looked for from there, as public endpoints serve no mainnet logs from before it
    const settings = { history_from: f.forkBlock };
    await keep(f, "umbra-viewing-key", UMBRA);
    process.exit(conform(f, [
        { name: "the owner's month: a token in and withdrawn to a vendor, ETH in", grant: grant("umbra-month", "umbra-viewing-key", account, [], key.fingerprint, f.start),
          material: key.file, settings, expect: { movements: [["received", "1250.000000"], ["received", "0.500000000000000000"], ["paid", "-1250.000000"]] } },
        { name: "the grant's assets limit the read to the token", grant: grant("umbra-token", "umbra-viewing-key", account, [token], key.fingerprint, f.start),
          material: key.file, settings, expect: { movements: [["received", "1250.000000"], ["paid", "-1250.000000"]], closing: "0.000000" } },
        { name: "a grant that begins after the owner was paid: the withdrawal since, from what it held", grant: grant("umbra-mid", "umbra-viewing-key", account, [token], key.fingerprint, mid),
          material: key.file, settings, expect: { movements: [["paid", "-1250.000000"]], closing: "0.000000" } },
        { name: "a stranger's viewing key, under the owner's grant", grant: grant("umbra-stranger", "umbra-viewing-key", account, [], other.fingerprint, f.start),
          material: other.file, expect: { error: "material-refused" } },
    ]));
} finally { f.anvil.kill(); }
