/* The shared test's month on Sepolia, through Soda Labs' live Bubble testnet. It runs inside Soda Labs' example project
   (github.com/soda-mpc/bubble-app-contracts, its wallet folder, installed), which has the private token and the helpers that
   onboard an account and encrypt an amount:

     cp test/scenario/month-scenario.ts $BUBBLE/scripts/ && cd $BUBBLE
     MNEMONIC="$(cat <test mnemonic>)" SEPOLIA_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com \
       PROXY_URL=https://proxy.testnet.bubble.sodalabs.xyz SCENARIO=<file> npx hardhat run scripts/month-scenario.ts --network sepolia

   The mnemonic's first account is the company and pays for everything (some 0.02 Sepolia ETH); the next are the customer, the
   supplier, the reader, a second reader and the token's master. A test USDC of 6 decimals and a private token over it; then:

     the company shields 50,000                                         public to private   +50,000.00
     the customer shields 5,000, then pays the company 1,234.56 privately  received            +1,234.56
     the customer pays the company 777.77 with the amount in public      received (public)     +777.77
     the company pays the supplier 2,500 and then 3,100.50 privately     paid       -2,500.00, -3,100.50
     the company unshields 400                                          private to public     -400.00
                                                                          the company holds 46,011.83

   Then the company gives the reader full view permission, the supplier gives it view permission for this token, and the
   company gives the second reader one and takes it back. The customer gives none. Written to SCENARIO. */
import hre from "hardhat";
import { writeFileSync } from "node:fs";
import { getUserKeyViaProxy, prepareMessageForBubble256 } from "../test/helpers/bubbleCryptoTransport";
import { delay, deployMockToken, deployPrivateToken } from "../test/helpers/testHelpers";

const PROXY = process.env.PROXY_URL ?? "https://proxy.testnet.bubble.sodalabs.xyz";
const ACL = "0x042bb9e9F4b6503D63E6b56b39114A634cd60a6b";
const of = (x: number) => BigInt(Math.round(x * 100)) * 10_000n;          // 6 decimals
const steps: { what: string; tx: string; block: number }[] = [];
async function step(what: string, sent: Promise<{ wait: () => Promise<{ hash: string; blockNumber: number } | null> }>) {
    const r = (await (await sent).wait())!;
    steps.push({ what, tx: r.hash, block: r.blockNumber });
    console.log(`${what}: block ${r.blockNumber}`);
    return r;
}

async function main() {
    const [company, customer, supplier, reader, reader2, master] = await hre.ethers.getSigners();
    console.log(`company ${company.address}, ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(company.address))} Sepolia ETH`);
    for (const p of [customer, supplier]) await step("fund for gas", company.sendTransaction({ to: p.address, value: hre.ethers.parseEther("0.004") }) as never);

    const usdc = await deployMockToken(hre, company, "Test USDC", "TUSDC");
    await step("six decimals", usdc.setDecimals(6));
    const token = await deployPrivateToken(hre, company, { underlyingAddress: await usdc.getAddress(), ownerAddress: company.address, masterAddress: master.address, name: "Private TUSDC", symbol: "pTUSDC" });
    const tokenAddress = await token.getAddress();
    console.log(`private token ${tokenAddress}`);
    await step("mint for the company", usdc.mint(company.address, of(100_000)));
    await step("mint for the customer", usdc.mint(customer.address, of(10_000)));
    await step("the company approves", usdc.approve(tokenAddress, of(50_000)));
    await step("the customer approves", (usdc.connect(customer) as typeof usdc).approve(tokenAddress, of(5_000)));
    const companyKey = await getUserKeyViaProxy(company as never, PROXY), customerKey = await getUserKeyViaProxy(customer as never, PROXY);
    const privately = (from: typeof company, key: Buffer, to: string, amount: bigint) => {
        const { encryptedHigh, encryptedLow } = prepareMessageForBubble256(amount, from.address, key.toString("hex"), tokenAddress);
        return (token.connect(from) as typeof token)["transfer(address,(address,(uint256,uint256)))"](to, { userAddress: from.address, ciphertext: { ciphertextHigh: encryptedHigh, ciphertextLow: encryptedLow } });
    };

    // the month
    await step("the company shields 50,000", token.shield(of(50_000)));
    await step("the customer shields 5,000", (token.connect(customer) as typeof token).shield(of(5_000)));
    await delay(10_000);
    await step("the customer pays the company 1,234.56 privately", privately(customer, customerKey, company.address, of(1_234.56)));
    await step("the customer pays the company 777.77 in public", (token.connect(customer) as typeof token)["transfer(address,uint256)"](company.address, of(777.77)));
    await delay(10_000);
    await step("the company pays the supplier 2,500 privately", privately(company, companyKey, supplier.address, of(2_500)));
    await delay(10_000);
    await step("the company pays the supplier 3,100.50 privately", privately(company, companyKey, supplier.address, of(3_100.5)));
    await delay(10_000);
    await step("the company unshields 400", token.unshield(of(400)));

    // the permissions
    const acl = new hre.ethers.Contract(ACL, ["function permitFullViewAccess(address,uint64)", "function permitContractViewAccess(address,address,uint64)", "function revokeFullViewPermission(address)"], company);
    const year = BigInt(Math.floor(Date.now() / 1000) + 365 * 86400);
    await step("the company gives the reader full view permission", acl.permitFullViewAccess(reader.address, year));
    await step("the supplier gives the reader view permission for this token", (acl.connect(supplier) as typeof acl).permitContractViewAccess(reader.address, tokenAddress, year));
    await step("the company gives the second reader full view permission", acl.permitFullViewAccess(reader2.address, year));
    await step("the company takes the second reader's permission back", acl.revokeFullViewPermission(reader2.address));

    const out = process.env.SCENARIO ?? "scenario-bubble.json";
    writeFileSync(out, JSON.stringify({ chain: 11155111, token: tokenAddress, underlying: await usdc.getAddress(),
        accounts: { company: company.address, customer: customer.address, supplier: supplier.address, reader: reader.address, reader2: reader2.address, master: master.address }, steps }, null, 2) + "\n");
    console.log(`\n${steps.length} steps, written to ${out}`);
}

main().catch(e => { console.error(e); process.exitCode = 1; });
