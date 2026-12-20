/* The shared test's cases for the Zama adapter (spec/adapter.md), on a Hardhat node running the fhEVM mock:
 *
 *   npx hardhat node                                                     (in this folder; another terminal)
 *   OUT=<scratch folder> npx hardhat run --network localhost test/conformance.ts
 *   npx tsx ../core/cbooks.ts conform <scratch folder>/conformance-case.json
 *
 * One month for the company in a confidential token: funded 100,000; payments of 2,500, 3,100.50, 1,875.25 and 400;
 * 1,234.56 from a customer; two payments in one block (10 to bob, 20 to carol: they share one balance step); and a
 * payment it could not cover (999,999: ERC-7984 moves 0). Then confidential USDC: 1,000 wrapped in, 100 paid to alice,
 * 200 unwrapped out. The company names reader 1 for both tokens; names reader 2 and removes it; never names reader 3.
 * Writes the readers' keys (and the company's, to be refused) into OUT, readable by this user only. */
import { HDNodeWallet, Wallet } from "ethers";
import { ethers, fhevm } from "hardhat";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACL_ABI, amount as amt, units } from "../src";

const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const TEST_MNEMONIC = "test test test test test test test test test test test junk";   // the node's public test accounts
const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
const now = async () => Number((await ethers.provider.getBlock("latest"))!.timestamp);
const wait = async (tx: Promise<{ wait(): Promise<unknown> }>) => (await tx).wait();

async function main() {
    await fhevm.initializeCLIApi();     // a script (not a test) starts the plugin itself
    mkdirSync(OUT, { recursive: true, mode: 0o700 });
    const key = (name: string, k: string) => { const p = join(OUT, `${name}.key`); writeFileSync(p, k, { mode: 0o600 }); return p; };
    const [issuer, company, alice, bob, carol, customer] = await ethers.getSigners();
    const start = (await now()) - 60;

    const token = await (await ethers.getContractFactory("BooksStable")).connect(issuer).deploy();
    const T = await token.getAddress();
    const enc = async (contract: string, from: string, a: string) => fhevm.createEncryptedInput(contract, from).add64(amt(a)).encrypt();
    const pay = async (c: any, at: string, from: any, to: string, a: string) => {
        const e = await enc(at, from.address, a);
        return c.connect(from)["confidentialTransfer(address,bytes32,bytes)"](to, e.handles[0], e.inputProof);
    };
    await wait(token.connect(issuer).mint(company.address, amt("100000")));
    await wait(token.connect(issuer).mint(customer.address, amt("5000")));
    for (const [to, a] of [[alice, "2500.00"], [bob, "3100.50"], [carol, "1875.25"]] as const) await wait(pay(token, T, company, to.address, a));
    await wait(pay(token, T, customer, company.address, "1234.56"));
    await wait(pay(token, T, company, alice.address, "400.00"));
    // two payments in one block
    const [e1, e2] = [await enc(T, company.address, "10.00"), await enc(T, company.address, "20.00")];
    await ethers.provider.send("evm_setAutomine", [false]);
    const t1 = await token.connect(company)["confidentialTransfer(address,bytes32,bytes)"](bob.address, e1.handles[0], e1.inputProof);
    const t2 = await token.connect(company)["confidentialTransfer(address,bytes32,bytes)"](carol.address, e2.handles[0], e2.inputProof);
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_setAutomine", [true]);
    await t1.wait(); await t2.wait();
    await wait(pay(token, T, company, bob.address, "999999.00"));       // more than it holds: moves 0

    // confidential USDC over a public USDC
    const usdc = await (await ethers.getContractFactory("TestUSDC")).connect(issuer).deploy();
    const wrapper = await (await ethers.getContractFactory("TestConfidentialWrapper")).connect(issuer).deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");
    const W = await wrapper.getAddress();
    await wait(usdc.connect(issuer).mint(company.address, amt("1000")));
    await wait(usdc.connect(company).approve(W, amt("1000")));
    await wait(wrapper.connect(company).wrap(company.address, amt("1000")));
    await wait(pay(wrapper, W, company, alice.address, "100.00"));
    const u = await enc(W, company.address, "200.00");
    await wait(wrapper.connect(company)["unwrap(address,address,bytes32,bytes)"](company.address, company.address, u.handles[0], u.inputProof));

    // the readers: named for both tokens; named and removed; never named
    const meta = await ethers.provider.send("fhevm_relayer_metadata", []);
    const acl = new ethers.Contract(meta.ACLAddress, ACL_ABI, company);
    const [r1, r2, r3] = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
    const expiry = (await now()) + 365 * 86400;
    for (const c of [T, W]) await wait(acl.delegateForUserDecryption(r1.address, c, expiry));
    await wait(acl.delegateForUserDecryption(r2.address, T, expiry));
    await wait(acl.revokeDelegationForUserDecryption(r2.address, T));
    const keys = { r1: key("reader1", r1.privateKey), r2: key("reader2", r2.privateKey), r3: key("reader3", r3.privateKey),
        company: key("company", HDNodeWallet.fromPhrase(TEST_MNEMONIC, undefined, "m/44'/60'/0'/0/1").privateKey) };

    const net = `eip155:${(await ethers.provider.getNetwork()).chainId}`, until = (await now()) + 3600;
    const account = `${net}:${company.address}`;
    const fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
    const request = (id: string, tokens: string[], reader: string, material: string) => ({
        version: "read-request/0", action: "read", material, period: { from: iso(start), until: iso(until) },
        endpoints: ["http://127.0.0.1:8545"], settings: { relayer: "mock" },
        grant: { version: "read-grant/0", id: `urn:uuid:zama-${id}`, family: "decrypt", method: "zama-acl-delegation", account,
            assets: tokens.map(t => `${net}/erc7984:${t}`), reader: `${net}:${reader}`,
            material: { kind: "the reader's key: it signs requests to read and holds no funds", fingerprint: fp(material), held_by: "the test" },
            from: iso(start), revocable: "network", issued_by: account, issued_at: iso(start) },
    });
    const m = (x: string) => units(amt(x));
    /** What an account paid for its payments: the ether it has less for each, one by one in its own transactions. */
    const costs = async (c: any, who: string) => Promise.all((await c.queryFilter(c.filters.ConfidentialTransfer(who, null))).map(async (e: any) => {
        const r = (await ethers.provider.getTransactionReceipt(e.transactionHash))!; return ethers.formatEther(r.fee).replace(/^(\d+)\.?(\d*)$/, (_: string, w: string, f: string) => `${w}.${f.padEnd(18, "0")}`); }));
    const cases = [
        { name: "the company's month in its token, as its named reader, and what its seven payments cost it", request: { ...request("month", [T], r1.address, keys.r1), fees: true },
          expect: { movements: [["funded", m("100000")], ["paid", m("-2500")], ["paid", m("-3100.50")], ["paid", m("-1875.25")], ["received", m("1234.56")],
              ["paid", m("-400")], ["paid", m("-10")], ["paid", m("-20")], ["paid", m("0")]], closing: m("93328.81"), fees: await costs(token, company.address) } },
        { name: "its confidential USDC: wrapped in, paid out, unwrapped", request: request("cusdc", [W], r1.address, keys.r1),
          expect: { movements: [["public to private", m("1000")], ["paid", m("-100")], ["private to public", m("-200")]], closing: m("700") } },
        { name: "a reader the company named, then removed", request: request("removed", [T], r2.address, keys.r2), expect: { error: "access-refused" } },
        { name: "a reader the company never named", request: request("never", [T], r3.address, keys.r3), expect: { error: "access-refused" } },
        { name: "another reader's key, under reader 1's grant", request: request("swapped", [T], r1.address, keys.r2), expect: { error: "material-refused" } },
        { name: "the company's own key, which can spend", request: request("own", [T], r1.address, keys.company), expect: { error: "material-refused" } },
    ];
    const out = join(OUT, "conformance-case.json");
    writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "zama", cases }, null, 2) + "\n");
    console.log(`${cases.length} cases written: ${out}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
