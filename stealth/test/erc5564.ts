/* ERC-5564, the shared test on a LOCAL FORK of Ethereum mainnet, against the real announcer and the real ERC-6538
   registry. The owner publishes its meta-address in the registry from an address of its own (the grant's account); a
   payer pays it at one-time addresses (two payments to one address in one block), and pays a stranger; the owner spends
   from one address to a vendor and moves between two of its own, with the one-time keys only it can make. ScopeLift's
   reference SDK must recognise the same addresses. Then, through the front door: the owner's month (seven movements,
   each read twice, balance 3,300), a stranger's viewing key refused, an account with no published keys refused.
     npx tsx test/erc5564.ts */
import assert from "node:assert/strict";
import { Contract, Wallet, getAddress, parseEther, parseUnits } from "ethers";
import { secp256k1 } from "@noble/curves/secp256k1";
import { newStealthAddress, stealthPrivateKey, toHex } from "../src/keys.js";
import { ANNOUNCER_ADDRESS } from "../src/read.js";
import { ERC6538 } from "../src/registry.js";
import { fileURLToPath } from "node:url";
import { findAdapters, receive } from "../../core/door.js";
import { conform, fork, grant, keep, material } from "./fork.js";

const f = await fork();
try {
    const { p, payer, usd } = f;
    const spendPriv = secp256k1.utils.randomPrivateKey(), viewPriv = secp256k1.utils.randomPrivateKey(), strangerView = secp256k1.utils.randomPrivateKey();
    const owner = { spendingPublicKey: secp256k1.getPublicKey(spendPriv, true), viewingPublicKey: secp256k1.getPublicKey(viewPriv, true) };
    const stranger = { spendingPublicKey: secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true), viewingPublicKey: secp256k1.getPublicKey(strangerView, true) };
    const vendor = Wallet.createRandom().address;

    // the owner publishes its meta-address in the real registry, from an address of its own
    const registrant = Wallet.createRandom().connect(p);
    await f.fund(registrant.address, "0x16345785D8A0000");
    await (await new Contract(ERC6538, ["function registerKeys(uint256 schemeId, bytes stealthMetaAddress)"], registrant)
        .registerKeys(1, toHex(new Uint8Array([...owner.spendingPublicKey, ...owner.viewingPublicKey])))).wait();

    const announcer = new Contract(ANNOUNCER_ADDRESS, ["function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata)"], payer);
    const tag = (x: ReturnType<typeof newStealthAddress>) => `0x${x.viewTag.toString(16).padStart(2, "0")}`;
    const pay = async (to: ReturnType<typeof newStealthAddress>, amount: string) => {
        await (await usd.transfer(to.stealthAddress, parseUnits(amount, 6))).wait();
        await (await announcer.announce(1, to.stealthAddress, to.ephemeralPublicKey, tag(to))).wait();
    };
    const A = newStealthAddress(owner), B = newStealthAddress(owner), C = newStealthAddress(owner), S = newStealthAddress(stranger);
    // a stranger's announcements that are none: no key, bytes that are no point of the curve, half a key; each names an address of the owner's
    for (const key of ["0x", `0x02${"ff".repeat(32)}`, A.ephemeralPublicKey.slice(0, 34)]) await (await announcer.announce(1, A.stealthAddress, key, tag(A))).wait();
    await pay(A, "1250"); await pay(S, "300"); await pay(B, "2400");
    // two payments to C in one block
    await p.send("evm_setAutomine", [false]);
    const t1 = await usd.transfer(C.stealthAddress, parseUnits("100", 6)), t2 = await usd.transfer(C.stealthAddress, parseUnits("50", 6));
    const n1 = await announcer.announce(1, C.stealthAddress, C.ephemeralPublicKey, tag(C));
    await p.send("evm_mine", []); await p.send("evm_setAutomine", [true]);
    await Promise.all([t1.wait(), t2.wait(), n1.wait()]);

    // the owner spends from A and moves from B to C, with the one-time keys only the owner can make
    const keyOf = (x: typeof A) => new Wallet(stealthPrivateKey(spendPriv, viewPriv, x.ephemeralPublicKey), p);
    for (const x of [A, B, C]) assert.equal(keyOf(x).address, getAddress(x.stealthAddress), "the derived key controls the one-time address");
    for (const x of [A, B]) await (await payer.sendTransaction({ to: x.stealthAddress, value: parseEther("0.01") })).wait();
    const mid = await f.later();
    await (await (usd.connect(keyOf(A)) as Contract).transfer(vendor, parseUnits("500", 6))).wait();
    await (await (usd.connect(keyOf(B)) as Contract).transfer(C.stealthAddress, parseUnits("400", 6))).wait();

    // the reference SDK recognises the same addresses with the same keys, and not the stranger's
    // (the SDK exports checkStealthAddress at run time; its type declarations do not reach it)
    const sdk = (await import("@scopelift/stealth-address-sdk")) as unknown as { checkStealthAddress(a: Record<string, unknown>): boolean };
    const check = (x: typeof A) => sdk.checkStealthAddress({ ephemeralPublicKey: x.ephemeralPublicKey as `0x${string}`, schemeId: 1, spendingPublicKey: toHex(owner.spendingPublicKey) as `0x${string}`,
        userStealthAddress: x.stealthAddress as `0x${string}`, viewingPrivateKey: toHex(viewPriv) as `0x${string}`, viewTag: tag(x) as `0x${string}` });
    for (const x of [A, B, C]) assert.equal(check(x), true, "ScopeLift recognises the owner's address");
    assert.equal(check(S), false, "ScopeLift does not take the stranger's");
    console.log("✓ ScopeLift's reference SDK agrees on every address");

    const account = `eip155:1:${registrant.address}`, assets = [`eip155:1/erc20:${await usd.getAddress()}`];
    const key = material(f, "owner.vk", toHex(viewPriv)), other = material(f, "stranger.vk", toHex(strangerView));
    const nobody = `eip155:1:${Wallet.createRandom().address}`;
    // the owner is new on this fork: looked for from there, as public endpoints serve no mainnet logs from before it
    const settings = { history_from: f.forkBlock };
    await keep(f, "erc5564-viewing-key", ANNOUNCER_ADDRESS);

    // an invoice: its address asked for through the front door, with the viewing key alone, and paid by a plain transfer from a
    // wallet that knows nothing of stealth addresses; nobody announces it
    const month = grant("erc5564-month", "erc5564-viewing-key", account, assets, key.fingerprint, f.start), adapters = findAdapters([fileURLToPath(new URL("../..", import.meta.url))]);
    const asked = (reference: string) => receive({ grant: month, material: key.file, asset: assets[0], reference, amount: "777.5", endpoints: [f.rpc] }, adapters), invoice = await asked("INV-1041");
    assert.equal(invoice.uri, `ethereum:${await usd.getAddress()}@1/transfer?address=${invoice.to}&uint256=777500000`);
    assert.deepEqual([(await asked("inv-1041")).to === invoice.to, (await asked("INV-1042")).to === invoice.to], [true, false], "an address for each number, however its case is written");
    assert.equal(new Wallet(stealthPrivateKey(spendPriv, viewPriv, invoice.carry.announcement!.ephemeral_public_key)).address, invoice.to, "the owner, and no one else, can spend from it");
    assert.equal(sdk.checkStealthAddress({ ephemeralPublicKey: invoice.carry.announcement!.ephemeral_public_key, schemeId: 1, spendingPublicKey: toHex(owner.spendingPublicKey), userStealthAddress: invoice.to, viewingPrivateKey: toHex(viewPriv), viewTag: invoice.carry.announcement!.metadata }), true, "and any wallet that knows ERC-5564 recognises it");
    const invoiced = await f.later();
    await (await usd.transfer(invoice.to, parseUnits("777.5", 6))).wait();
    console.log("✓ an invoice's own address: the owner's to spend from, and recognised by ScopeLift's SDK");
    process.exit(conform(f, [
        { name: "the owner's month: payments in (two in one block), one out, one between its own addresses", grant: grant("erc5564-month", "erc5564-viewing-key", account, assets, key.fingerprint, f.start),
          material: key.file, settings, expect: { movements: [["received", "1250.000000"], ["received", "2400.000000"], ["received", "100.000000"], ["received", "50.000000"],
              ["paid", "-500.000000"], ["to own account", "-400.000000"], ["from own account", "400.000000"]], closing: "3300.000000" } },
        { name: "a grant that begins after the owner was paid: what those addresses spend since, and their whole balance", grant: grant("erc5564-mid", "erc5564-viewing-key", account, assets, key.fingerprint, mid),
          material: key.file, settings, expect: { movements: [["paid", "-500.000000"], ["to own account", "-400.000000"], ["from own account", "400.000000"]], closing: "3300.000000" } },
        { name: "told of the invoice, the read finds what was paid to its address, and says which it was", grant: grant("erc5564-invoice", "erc5564-viewing-key", account, assets, key.fingerprint, invoiced),
          material: key.file, settings, references: ["INV-1041", "INV-1042"], expect: { movements: [["received", "777.500000"]], references: ["INV-1041"], closing: "4077.500000" } },
        { name: "not told of it, the read does not know it", grant: grant("erc5564-untold", "erc5564-viewing-key", account, assets, key.fingerprint, invoiced),
          material: key.file, settings, expect: { movements: [], closing: "3300.000000" } },
        { name: "a stranger's viewing key, under the owner's grant", grant: grant("erc5564-stranger", "erc5564-viewing-key", account, assets, other.fingerprint, f.start),
          material: other.file, expect: { error: "material-refused" } },
        { name: "an account that published no keys", grant: grant("erc5564-nobody", "erc5564-viewing-key", nobody, assets, key.fingerprint, f.start),
          material: key.file, settings, expect: { error: "request-invalid" } },
    ]));
} finally { f.anvil.kill(); }
