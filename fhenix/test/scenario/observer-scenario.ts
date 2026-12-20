/* A scenario for the Fhenix reader's OBSERVER method (local only, CoFHE mocks), run inside a checkout of
   fhenix-confidential-contracts: Fhenix's ConfidentialHarness, the ERC20Confidential core and library that production
   tokens use, with test seams that expose the token's observer. Alice shields 1,000 BEFORE the token names an observer;
   then it names one; Alice pays Bob 250, Bob pays her 50, she unshields 100. The token grants the observer the two
   values from before it (the shield's amount and Alice's balance after it), then names a second observer, and Alice
   pays Bob 5, which only the second can open. Writes scenario-observer.json: the token, the blocks, the block of the
   change, and the fresh test keys of both observers and a stranger (they hold nothing; test/conformance.ts makes each
   one's own permit, as Hardhat's helper signs only for the node's own accounts). The mocks derive a value's handle
   from the value and keep grants for the node's life, so amounts are distinct and the keys fresh on every run. */
import { writeFileSync } from "node:fs";
import hre, { ethers } from "hardhat";
import { Encryptable } from "@cofhe/sdk";

const LIB = "contracts/ERC20Confidential/ERC20ConfidentialLib.sol:ERC20ConfidentialLib";
const TRANSFER = ethers.id("ConfidentialTransfer(address,address,bytes32)");

async function main() {
    const [admin, alice, bob] = await ethers.getSigners();
    const observer = ethers.Wallet.createRandom(), second = ethers.Wallet.createRandom(), stranger = ethers.Wallet.createRandom();
    const lib = await ethers.deployContract(LIB); await lib.waitForDeployment();
    const token = await (await ethers.getContractFactory("ConfidentialHarness", { libraries: { [LIB]: await lib.getAddress() } })).deploy();
    await token.waitForDeployment();
    const t = token as any, at = await token.getAddress();
    await (await t.initialize(6)).wait();
    const fromBlock = await ethers.provider.getBlockNumber() + 1;

    await (await t.ledgerMintPublic(alice.address, 1_000_000_000n)).wait();
    const shield = await (await t.connect(alice).shield(1_000_000_000n)).wait();
    const past = [shield.logs.find((l: any) => l.topics[0] === TRANSFER).topics[3], await t.confidentialBalanceOf(alice.address)];

    await (await t.connect(admin).setObserverPublic(observer.address)).wait();
    const aliceC = await hre.cofhe.createClientWithBatteries(alice), bobC = await hre.cofhe.createClientWithBatteries(bob);
    const pay = async (from: typeof alice, client: typeof aliceC, to: string, amount: bigint) => {
        const [enc, proof] = await client.encryptInputs([Encryptable.uint64(amount)]).setConsumingContract(at).execute() as any;
        await (await t.connect(from)["confidentialTransfer(address,bytes32,bytes)"](to, enc, proof)).wait();
    };
    await pay(alice, aliceC, bob.address, 250_000_000n);
    await pay(bob, bobC, alice.address, 50_000_000n);
    await (await t.connect(alice)["unshield(uint64)"](100_000_000n)).wait();
    await (await t.connect(admin).grantPastPublic(observer.address, past)).wait();
    const replaced = (await (await t.connect(admin).setObserverPublic(second.address)).wait()).blockNumber;
    await pay(alice, aliceC, bob.address, 5_000_000n);
    const toBlock = await ethers.provider.getBlockNumber();

    writeFileSync("scenario-observer.json", JSON.stringify({ rpc: "http://127.0.0.1:8545", chainId: 31337, token: at, admin: admin.address, alice: alice.address,
        bob: bob.address, observer: observer.address, second: second.address, stranger: stranger.address, fromBlock, toBlock, replaced,
        observerKey: observer.privateKey, secondKey: second.privateKey, strangerKey: stranger.privateKey }, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
    console.log("observer scenario written: blocks", fromBlock, "to", toBlock);
}
main().catch(e => { console.error(e); process.exit(1); });
