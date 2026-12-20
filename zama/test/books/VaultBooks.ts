/* A MONTH OF BOOKS FOR ONE DEPOSITOR IN A ZAMA CONFIDENTIAL VAULT, on the fhEVM's local mock (encryption simulated;
 * the access rules, the batch flow and the public decryption proofs are the real code paths).
 *
 * The stack is Zama's first vault design (zama.org, 17 Jun 2026): cUSDC, confidential vault shares over a public
 * ERC-4626 vault, a deposit batcher and a withdrawal batcher (OpenZeppelin BatcherConfidential).
 *
 * Books never holds the depositor's key. The depositor names Books as a DELEGATE in Zama's access list
 * (ACL.delegateForUserDecryption, one entry per contract, with an expiry), and Books decrypts with its own key and
 * signature. At the end the depositor revokes one delegation and Books can no longer read that contract.
 *
 * The month (January 2030) for "fund": a top-up shielded, a deposit with two others, a deposit joined then quit
 * (the batch then executes with one depositor, whose amount the public can read), a withdrawal, an unshield, and a
 * deposit still waiting in a batch at the close. The vault earns yield three times.
 *
 *   npx hardhat test test/VaultBooks.ts        (SHOW=1 prints the close; the files land in out/)
 */
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import * as path from "path";
import { ACL_ABI, amount as amt, delegateDecrypt, ownerDecrypt, units, vaultBooks, vaultStack, writeFiles } from "../../src";

const ACL = "0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D"; // the mock chain's ACL (ZamaConfig, chain 31337)
const OUT = path.resolve(__dirname, "../out");
const at = (d: string) => Math.floor(Date.parse(d) / 1000);

describe("Books for a confidential vault depositor (Zama)", function () {
  let s: HardhatEthersSigner[];
  let fund: HardhatEthersSigner, bob: HardhatEthersSigner, carol: HardhatEthersSigner, keeper: HardhatEthersSigner, books: HardhatEthersSigner;
  let usdc: any, vault: any, cUsdc: any, cShares: any, dep: any, red: any;
  let A: Record<string, string>;

  const go = (d: string) => time.increaseTo(at(d));
  const wait = async (p: Promise<any>) => (await p).wait();
  const shield = async (u: HardhatEthersSigner, a: string) => {
    await wait(usdc.mint(u.address, amt(a)));
    await wait(usdc.connect(u).approve(A.cUsdc, amt(a)));
    await wait(cUsdc.connect(u).wrap(u.address, amt(a)));
  };
  const join = async (u: HardhatEthersSigner, tok: any, tokAddr: string, batcher: string, a: string) => {
    const enc = await fhevm.createEncryptedInput(tokAddr, u.address).add64(amt(a)).encrypt();
    await wait(tok.connect(u)["confidentialTransferAndCall(address,bytes32,bytes,bytes)"](batcher, enc.handles[0], enc.inputProof, "0x"));
  };
  const run = async (bat: any, from: any) => {
    const id = await bat.currentBatchId();
    await wait(bat.connect(keeper).dispatchBatch());
    const h = await from.unwrapAmount(await bat.unwrapRequestId(id));
    const r = await fhevm.publicDecrypt([h]);
    await wait(bat.connect(keeper).dispatchBatchCallback(id, r.clearValues[h] as bigint, r.decryptionProof));
    return id;
  };
  const yieldPct = async (bp: bigint) => wait(usdc.mint(A.vault, ((await vault.totalAssets()) * bp) / 10000n));

  before(async function () {
    if (!fhevm.isMock) this.skip();
    s = await ethers.getSigners();
    [, fund, bob, carol, keeper, books] = s;
    usdc = await (await ethers.getContractFactory("TestUSDC")).deploy();
    vault = await (await ethers.getContractFactory("TestYieldVault")).deploy(await usdc.getAddress());
    const W = await ethers.getContractFactory("TestConfidentialWrapper");
    cUsdc = await W.deploy(await usdc.getAddress(), "Confidential USDC", "cUSDC");
    cShares = await W.deploy(await vault.getAddress(), "Confidential Test Prime", "ctpUSDC");
    dep = await (await ethers.getContractFactory("VaultDepositBatcher")).deploy(await cUsdc.getAddress(), await cShares.getAddress(), await vault.getAddress());
    red = await (await ethers.getContractFactory("VaultRedeemBatcher")).deploy(await cShares.getAddress(), await cUsdc.getAddress(), await vault.getAddress());
    A = {
      usdc: await usdc.getAddress(), vault: await vault.getAddress(), cUsdc: await cUsdc.getAddress(),
      cShares: await cShares.getAddress(), dep: await dep.getAddress(), red: await red.getAddress(),
    };

    // December 2029: the fund's position before the month (the opening balances)
    await go("2029-12-10T09:00:00Z");
    await shield(fund, "50000");
    await shield(bob, "40000");
    await join(fund, cUsdc, A.cUsdc, A.dep, "30000");
    await join(bob, cUsdc, A.cUsdc, A.dep, "20000");
    await go("2029-12-11T09:00:00Z");
    const b1 = await run(dep, cUsdc);
    await wait(dep.claim(b1, fund.address));
    await wait(dep.claim(b1, bob.address));
    await go("2029-12-20T00:00:00Z");
    await yieldPct(50n);

    // the fund names Books as its delegate for the four contracts, until the end of 2030 (chain time)
    await go("2029-12-28T10:00:00Z");
    const acl = new ethers.Contract(ACL, ACL_ABI, fund);
    for (const c of [A.cUsdc, A.cShares, A.dep, A.red]) await wait(acl.delegateForUserDecryption(books.address, c, at("2031-01-01T00:00:00Z")));

    // January 2030
    await go("2030-01-03T10:00:00Z");
    await shield(fund, "100000"); // a top-up from the fund's own USDC
    await shield(carol, "30000");
    await go("2030-01-05T10:00:00Z");
    await join(fund, cUsdc, A.cUsdc, A.dep, "60000");
    await join(bob, cUsdc, A.cUsdc, A.dep, "15000");
    await join(carol, cUsdc, A.cUsdc, A.dep, "15000");
    await go("2030-01-05T18:00:00Z");
    const b2 = await run(dep, cUsdc);
    await go("2030-01-06T09:00:00Z");
    await wait(dep.claim(b2, fund.address));
    await wait(dep.claim(b2, bob.address));
    await wait(dep.claim(b2, carol.address));
    await go("2030-01-10T00:00:00Z");
    await yieldPct(40n);
    await go("2030-01-12T10:00:00Z");
    await join(fund, cUsdc, A.cUsdc, A.dep, "5000");
    await join(carol, cUsdc, A.cUsdc, A.dep, "8000");
    await go("2030-01-13T10:00:00Z");
    await wait(dep.connect(fund).quit(await dep.currentBatchId())); // changed its mind
    await go("2030-01-14T10:00:00Z");
    const b3 = await run(dep, cUsdc); // carol alone: the public total is her deposit
    await wait(dep.claim(b3, carol.address));
    await go("2030-01-20T00:00:00Z");
    await yieldPct(30n);
    await go("2030-01-22T10:00:00Z");
    await join(fund, cShares, A.cShares, A.red, "25000");
    await join(bob, cShares, A.cShares, A.red, "10000");
    await go("2030-01-23T10:00:00Z");
    const r1 = await run(red, cShares);
    await go("2030-01-24T10:00:00Z");
    await wait(red.claim(r1, fund.address));
    await go("2030-01-26T10:00:00Z");
    { // unshield 10,000 cUSDC back to the fund's own USDC
      const enc = await fhevm.createEncryptedInput(A.cUsdc, fund.address).add64(amt("10000")).encrypt();
      const rc = await wait(cUsdc.connect(fund)["unwrap(address,address,bytes32,bytes)"](fund.address, fund.address, enc.handles[0], enc.inputProof));
      const ev = rc.logs.map((l: any) => { try { return cUsdc.interface.parseLog(l); } catch { return null; } }).find((x: any) => x?.name === "UnwrapRequested");
      const req = ev.args[1];
      const h = await cUsdc.unwrapAmount(req);
      const r = await fhevm.publicDecrypt([h]);
      await wait(cUsdc.finalizeUnwrap(req, r.clearValues[h] as bigint, r.decryptionProof));
    }
    await go("2030-01-28T00:00:00Z");
    await yieldPct(25n);
    await go("2030-01-30T10:00:00Z");
    await join(fund, cUsdc, A.cUsdc, A.dep, "3000"); // still waiting in batch 4 at the close
    await join(bob, cUsdc, A.cUsdc, A.dep, "4000");
    await go("2030-02-02T10:00:00Z");
    await run(dep, cUsdc); // after the period: must not appear in January
  });

  // Books decrypts as the delegate, with its own key; it never sees the fund's key.
  const asDelegate = () => delegateDecrypt(fhevm, books, fund.address, [A.cUsdc, A.cShares, A.dep, A.red]);

  it("closes January for the fund, as its delegate, and every check passes", async function () {
    const names = new Map([[A.dep, "deposit batcher"], [A.red, "withdrawal batcher"], [fund.address, "fund"], [bob.address, "bob"], [carol.address, "carol"]].map(([a, n]) => [a.toLowerCase(), n]));
    // the library's own contract definitions, not the test's compiled ones
    const st = vaultStack({ cUsdc: A.cUsdc, cShares: A.cShares, vault: A.vault, dep: A.dep, red: A.red }, ethers.provider);
    const r = await vaultBooks(st, fund.address, await asDelegate(), at("2030-01-01T00:00:00Z"), at("2030-02-01T00:00:00Z"), { provider: ethers.provider, names });
    writeFiles(path.join(OUT, "zama-vault-2030-01"), r.files);
    if (process.env.SHOW) console.log("\n" + r.files["close.md"] + "\n" + r.files["public-view.csv"]);
    expect(r.problems).to.deep.equal([]);
    expect(r.yieldSum > 0n).to.equal(true);
    expect(r.close.dep.map((x) => [x.id, x.state, units(x.deposit)])).to.deep.equal([[4, "Pending", "3000.000000"]]);
    expect(units(r.external)).to.equal("90000.000000");
    // the token movements also come out as movement/2 records, each read twice and agreeing
    const moves = JSON.parse(r.files["movements.json"]);
    expect(moves.length).to.be.greaterThan(0);
    for (const m of moves) { expect(m.version).to.equal("movement/2"); expect(m.checks.startsWith("two reads agree")).to.equal(true); } // 100,000 shielded - 10,000 unshielded
  });

  it("makes no journal of amounts that did not decrypt", async function () {
    const st = vaultStack({ cUsdc: A.cUsdc, cShares: A.cShares, vault: A.vault, dep: A.dep, red: A.red }, ethers.provider);
    const r = await vaultBooks(st, fund.address, async () => null, at("2030-01-01T00:00:00Z"), at("2030-02-01T00:00:00Z"), { provider: ethers.provider });
    expect(r.problems.some((p) => p.startsWith("COULD NOT decrypt"))).to.equal(true);
    expect(r.files["journal.csv"]).to.equal(undefined);
  });

  it("without the delegation, Books reads nothing; and bob cannot read the fund", async function () {
    const h = await cUsdc.confidentialBalanceOf(fund.address);
    const asBooks = await asDelegate();
    expect((await asBooks(h, A.cUsdc)) === null).to.equal(false);
    const acl = new ethers.Contract(ACL, ["function revokeDelegationForUserDecryption(address,address)"], fund);
    await wait(acl.revokeDelegationForUserDecryption(books.address, A.cUsdc));
    // a reader keeps what it already read for the rest of its close; the next reader asks the chain afresh
    const afterRevoke = await asDelegate();
    expect((await afterRevoke(h, A.cUsdc)) === null).to.equal(true); // revoked: no longer readable
    const sharesH = await cShares.confidentialBalanceOf(fund.address);
    expect((await afterRevoke(sharesH, A.cShares)) === null).to.equal(false); // the other delegations still stand
    const asBob = await ownerDecrypt(fhevm, bob, [A.cUsdc]);
    expect(await asBob(h, A.cUsdc)).to.equal(null);
  });
});
