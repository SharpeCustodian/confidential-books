/* A scenario for confidential-books' Fhenix reader (local only, CoFHE mocks): a confidential USD (FHERC20 ERC-20
   wrapper, ERC-7984) over a six-decimal test dollar. Alice shields 1,000, pays Bob 250, Bob pays her 50, she unshields
   100. Then Alice shares her read access with a separate READER address (a sharing ACP), and the reader imports it;
   she gives the reader a second share and revokes it; Bob gives the reader a share of his own. Writes scenario.json:
   the token, the block range, and the three shares as the reader imported them (test material: scratch only). */
import { writeFileSync } from "node:fs";
import hre, { ethers } from "hardhat";
import { Encryptable } from "@cofhe/sdk";
import { ACPUtils, ACP_REVOKER_ABI } from "@cofhe/sdk/acps";

const LIB = "contracts/ERC20Confidential/ERC20ConfidentialLib.sol:ERC20ConfidentialLib";

async function main() {
    const [, alice, bob, reader] = await ethers.getSigners();
    const usd = await (await ethers.getContractFactory("ERC20_Harness")).deploy("Test USD", "TUSD", 6); await usd.waitForDeployment();
    const lib = await ethers.deployContract(LIB); await lib.waitForDeployment();
    const cusd = await (await ethers.getContractFactory("FHERC20ERC20Wrapper_Harness", { libraries: { [LIB]: await lib.getAddress() } }))
        .deploy(usd.target, "Confidential Test USD", "cTUSD", "https://example.com/ctusd.json");
    await cusd.waitForDeployment();
    const fromBlock = await ethers.provider.getBlockNumber() + 1;

    const aliceC = await hre.cofhe.createClientWithBatteries(alice), bobC = await hre.cofhe.createClientWithBatteries(bob);
    await (await (usd as any).mint(alice.address, 1_000_000_000n)).wait();
    await (await (usd as any).connect(alice).approve(cusd.target, 1_000_000_000n)).wait();
    await (await (cusd as any).connect(alice).shield(alice.address, 1_000_000_000n)).wait();

    const pay = async (from: typeof alice, client: typeof aliceC, to: string, amount: bigint) => {
        const [enc, proof] = await client.encryptInputs([Encryptable.uint64(amount)]).setConsumingContract(await cusd.getAddress()).execute();
        await (await (cusd as any).connect(from)["confidentialTransfer(address,bytes32,bytes)"](to, enc, proof)).wait();
    };
    await pay(alice, aliceC, bob.address, 250_000_000n);
    await pay(bob, bobC, alice.address, 50_000_000n);
    await (await (cusd as any).connect(alice)["unshield(address,address,uint64)"](alice.address, alice.address, 100_000_000n)).wait();
    const toBlock = await ethers.provider.getBlockNumber();

    // Alice shares her read access with the reader; the reader imports it with its own signature
    const readerC = await hre.cofhe.createClientWithBatteries(reader);
    const sharing = await aliceC.acp.createSharing({ issuer: alice.address, recipient: reader.address, name: "books reader" });
    const imported = await readerC.acp.importShared(ACPUtils.serialize(sharing) as any);
    // each share needs its own revocation handle (revokerData, with the chain's revoker): left unset, every share from one
    // client carries the same one, and revoking any of them revokes them all
    const second = await aliceC.acp.createSharing({ issuer: alice.address, recipient: reader.address, name: "books reader, revoked",
        revokerContract: (sharing as any).revokerContract, revokerData: (sharing as any).revokerData + 1 });
    if ((second as any).revokerData === (sharing as any).revokerData) throw new Error("the two shares share a revocation handle");
    const revoked = await readerC.acp.importShared(ACPUtils.serialize(second) as any);
    // revoked through the share's own revoker, by its issuer (Hardhat's helper client carries no chain for the SDK's call)
    await (await (new ethers.Contract(second.revokerContract, ACP_REVOKER_ABI as any, alice) as any).revokeSingle(BigInt(second.revokerData))).wait();
    const bobs = await readerC.acp.importShared(ACPUtils.serialize(await bobC.acp.createSharing({ issuer: bob.address, recipient: reader.address, name: "Bob's share" })) as any);
    writeFileSync("scenario.json", JSON.stringify({ rpc: "http://127.0.0.1:8545", chainId: 31337, token: await cusd.getAddress(), underlying: await usd.getAddress(),
        alice: alice.address, bob: bob.address, reader: reader.address, fromBlock, toBlock, acp: ACPUtils.serialize(imported),
        revokedAcp: ACPUtils.serialize(revoked), bobAcp: ACPUtils.serialize(bobs) }, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
    console.log("scenario written: blocks", fromBlock, "to", toBlock);
}
main().catch(e => { console.error(e); process.exit(1); });
