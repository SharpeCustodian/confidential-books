/* A month of books for one account in an ERC-7984 confidential token, on the fhEVM's local mock (encryption
 * simulated; the access rules and the decryption flow are the real code paths). Funding, payroll, a customer paying in.
 *
 *   npx hardhat test test/TokenBooks.ts
 */
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { expect } from "chai";
import { amount as amt, ownerDecrypt, planOf, tokenBooks } from "../src";

describe("Books for an ERC-7984 confidential token (Zama)", function () {
  let s: HardhatEthersSigner[];
  let token: any, tokenAddress: string;
  let names: Map<string, string>;
  const pay = async (from: HardhatEthersSigner, to: HardhatEthersSigner, a: string) => {
    const enc = await fhevm.createEncryptedInput(tokenAddress, from.address).add64(amt(a)).encrypt();
    await (await token.connect(from)["confidentialTransfer(address,bytes32,bytes)"](to.address, enc.handles[0], enc.inputProof)).wait();
  };
  const month = ["pay alice 2500.00", "pay bob 3100.50", "pay carol 1875.25", "receive customer 1234.56", "pay alice 400.00"];
  const books = async (who: HardhatEthersSigner, plan: string[]) =>
    tokenBooks(tokenAddress, who.address, await ownerDecrypt(fhevm, who, [tokenAddress]), { provider: ethers.provider, names, plan: planOf(plan) });

  before(async function () {
    if (!fhevm.isMock) this.skip();
    s = await ethers.getSigners();
    const [issuer, company, alice, bob, carol, customer] = s;
    names = new Map([[company, "company"], [alice, "alice"], [bob, "bob"], [carol, "carol"], [customer, "customer"]].map(([a, n]) => [(a as HardhatEthersSigner).address.toLowerCase(), n as string]));
    token = await (await ethers.getContractFactory("BooksStable")).connect(issuer).deploy();
    tokenAddress = await token.getAddress();
    await (await token.connect(issuer).mint(company.address, amt("100000"))).wait();
    await (await token.connect(issuer).mint(customer.address, amt("5000"))).wait();
    await pay(company, alice, "2500.00");
    await pay(company, bob, "3100.50");
    await pay(company, carol, "1875.25");
    await pay(customer, company, "1234.56");
    await pay(company, alice, "400.00");
  });

  it("a clean month ties out, every amount read two ways, agreeing", async () => {
    const r = await books(s[1], month);
    expect(r.problems, r.problems.join("\n")).to.deep.equal([]);
    expect(r.closing).to.equal(amt("93358.81"));
    expect(r.rows.filter((x) => x.movement !== "funded").every((x) => x.checks === "two reads agree")).to.equal(true);
  });

  it("a planned payment never made is named", async () => {
    const r = await books(s[1], [...month, "pay carol 500.00"]);
    expect(r.problems).to.include("IN PLAN, NOT DONE: pay carol 500.000000");
  });

  it("a wrong amount on the plan is caught", async () => {
    const r = await books(s[1], month.map((l) => l.replace("3100.50", "3100.00")));
    expect(r.problems.some((p) => p.includes("NOT IN PLAN: pay bob"))).to.equal(true);
  });

  it("someone else's key reads nothing that is not theirs", async () => {
    // alice reading the company's account: she is a party to her own two payments and nothing else.
    const asAlice = await ownerDecrypt(fhevm, s[2], [tokenAddress]);
    const toBob = await token.queryFilter(token.filters.ConfidentialTransfer(s[1].address, s[3].address), 0);
    expect(await asAlice(toBob[0].args[2], tokenAddress), "alice could decrypt the company's payment to bob").to.equal(null);
    expect(await asAlice(await token.confidentialBalanceOf(s[1].address), tokenAddress), "alice could decrypt the company's balance").to.equal(null);
  });

  it("a contractor's own books tie out (payments in)", async () => {
    const r = await books(s[2], ["receive company 2500.00", "receive company 400.00"]);
    expect(r.problems, r.problems.join("\n")).to.deep.equal([]);
    expect(r.closing).to.equal(amt("2900.00"));
  });

  it("the journal balances and every ledger row is in the shared format", async () => {
    const r = await books(s[1], month);
    let dr = 0n, cr = 0n;
    for (const line of r.files["journal.csv"].trim().split("\n").slice(1)) {
      const c = line.split(",");
      if (c[5]) dr += amt(c[5]);
      if (c[6]) cr += amt(c[6]);
    }
    expect(dr).to.equal(cr);
    const ledger = r.files["ledger.csv"].trim().split("\n");
    expect(ledger[0]).to.equal("rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,balance_after,matched,checks");
    expect(ledger.length - 1).to.equal(r.rows.length);
  });

  it("a payment nobody planned is named, and a payment that could not be covered shows as moving 0", async () => {
    await pay(s[1], s[3], "99.99"); // unplanned
    await pay(s[1], s[4], "999999.00"); // more than the balance: ERC-7984 moves 0 and the transaction succeeds
    const r = await books(s[1], [...month, "pay carol 999999.00"]);
    expect(r.problems.some((p) => p.includes("NOT IN PLAN: pay bob"))).to.equal(true);
    expect(r.problems.some((p) => p.includes("MOVED 0"))).to.equal(true);
    expect(r.problems).to.include("IN PLAN, NOT DONE: pay carol 999999.000000");
  });
});
