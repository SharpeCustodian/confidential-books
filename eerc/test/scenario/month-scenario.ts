/* A scenario for confidential-books' eERC adapter (local only), run inside a checkout of eERC (see README.md):
   a converter eERC with 2 decimals over a 6-decimal test dollar; Alice, Bob and two auditors.
   Alice deposits 600.123456 and 400 TUSD in one block (credited 600.12 and 400.00; the 0.003456 the eERC cannot hold
   goes back to her as dust), pays Bob 250, Bob pays her 50, she withdraws 100; then the token names the second auditor,
   and Alice pays Bob 30. Every proof is made by eERC's own circuits. Writes what the cases need to scenario.json
   (every key in it is a throwaway key for this local chain). */
import { writeFileSync } from "node:fs";
import { ethers, zkit } from "hardhat";
import { genPrivKey } from "maci-crypto";
import { deployLibrary, deployVerifiers, privateTransfer, withdraw, getDecryptedBalance } from "../test/helpers";
import { User } from "../test/user";
import { processPoseidonEncryption } from "../src";
import { EncryptedERC__factory, Registrar__factory, SimpleERC20__factory } from "../typechain-types";

async function main() {
    const [owner, aliceS, bobS, auditor1S, auditor2S] = await ethers.getSigners();
    const chainId = BigInt((await ethers.provider.getNetwork()).chainId);
    const time = async () => Number((await ethers.provider.getBlock("latest"))!.timestamp);
    const start = (await time()) - 60;
    const v = await deployVerifiers(owner, false);
    const babyJubJub = await deployLibrary(owner);
    const usd = await new SimpleERC20__factory(owner).deploy("Test USD", "TUSD", 6); await usd.waitForDeployment();
    const registrar = await new Registrar__factory(owner).deploy(v.registrationVerifier); await registrar.waitForDeployment();
    const eerc = await new EncryptedERC__factory({ "contracts/libraries/BabyJubJub.sol:BabyJubJub": babyJubJub }).connect(owner).deploy({
        registrar: registrar.target, isConverter: true, name: "Encrypted USD", symbol: "eUSD", mintVerifier: v.mintVerifier, withdrawVerifier: v.withdrawVerifier,
        transferVerifier: v.transferVerifier, burnVerifier: v.burnVerifier, decimals: 2 });
    await eerc.waitForDeployment();
    const [alice, bob, auditor1, auditor2] = [aliceS, bobS, auditor1S, auditor2S].map(s => new User(s));

    const reg = await zkit.getCircuit("RegistrationCircuit");
    for (const u of [alice, bob, auditor1, auditor2]) {
        const proof = await reg.generateProof({ SenderPrivateKey: u.formattedPrivateKey, SenderPublicKey: u.publicKey, SenderAddress: BigInt(u.signer.address), ChainID: chainId, RegistrationHash: u.genRegistrationHash(chainId) } as never);
        const cd = await reg.generateCalldata(proof);
        await (await registrar.connect(u.signer).register({ proofPoints: cd.proofPoints, publicSignals: cd.publicSignals } as never)).wait();
    }
    await (await eerc.connect(owner).setAuditorPublicKey(auditor1.signer.address)).wait();
    const auditorKey = async () => [...(await eerc.auditorPublicKey())].map(BigInt);

    // two deposits in one block: the eERC credits each in its own 2 decimals, and returns what it cannot hold
    await (await usd.mint(aliceS.address, 1_000_123_456n)).wait();
    await (await usd.connect(aliceS).approve(eerc.target, 1_000_123_456n)).wait();
    await ethers.provider.send("evm_setAutomine", [false]);
    const deposits = [];
    for (const [raw, credited] of [[600_123_456n, 60_012n], [400_000_000n, 40_000n]] as const) {
        const pct = processPoseidonEncryption([credited], alice.publicKey);
        // a gas limit of its own: with automining off, the node gives each transaction the whole block's, and the second
        // would never fit beside the first
        deposits.push(await eerc.connect(aliceS)["deposit(uint256,address,uint256[7])"](raw, usd.target, [...pct.ciphertext, ...pct.authKey, pct.nonce], { gasLimit: 2_000_000n }));
    }
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_setAutomine", [true]);
    for (const d of deposits) await d.wait();
    const tokenId = await eerc.tokenIds(usd.target);

    const balanceOf = async (u: User) => { const b = await eerc.balanceOf(u.signer.address, tokenId); return { b, plain: await getDecryptedBalance(u.privateKey, b.amountPCTs, b.balancePCT, b.eGCT) }; };
    const pay = async (from: User, to: User, amount: bigint) => {
        const { b, plain } = await balanceOf(from);
        const { proof, senderBalancePCT } = await privateTransfer(from, plain, to.publicKey, amount, [...b.eGCT.c1, ...b.eGCT.c2], await auditorKey());
        await (await eerc.connect(from.signer)["transfer(address,uint256,((uint256[2],uint256[2][2],uint256[2]),uint256[32]),uint256[7])"](to.signer.address, tokenId, proof, senderBalancePCT)).wait();
    };
    await pay(alice, bob, 25_000n);
    await pay(bob, alice, 5_000n);
    const { b, plain } = await balanceOf(alice);
    const w = await withdraw(10_000n, alice, [...b.eGCT.c1, ...b.eGCT.c2], plain, await auditorKey());
    await (await eerc.connect(aliceS)["withdraw(uint256,((uint256[2],uint256[2][2],uint256[2]),uint256[16]),uint256[7])"](tokenId, w.proof, w.userBalancePCT)).wait();

    // the token names the second auditor; what comes after is encrypted to it
    const rotation = await (await eerc.connect(owner).setAuditorPublicKey(auditor2.signer.address)).wait();
    const rotated = Number((await ethers.provider.getBlock(rotation!.blockNumber))!.timestamp);
    await pay(alice, bob, 3_000n);

    const final = { alice: (await balanceOf(alice)).plain, bob: (await balanceOf(bob)).plain };
    writeFileSync("scenario.json", JSON.stringify({
        rpc: "http://127.0.0.1:8545", chainId: Number(chainId), eerc: eerc.target, underlying: usd.target, start, rotated, end: await time(),
        alice: aliceS.address, bob: bobS.address, auditor1: auditor1S.address, auditor2: auditor2S.address,
        keys: { alice: alice.privateKey.toString(), bob: bob.privateKey.toString(), auditor1: auditor1.privateKey.toString(),
            auditor2: auditor2.privateKey.toString(), never: genPrivKey().toString() },
        expected: { alice: final.alice.toString(), bob: final.bob.toString() },
    }, null, 2));
    console.log("scenario written", final);
}
main().catch(e => { console.error(e); process.exit(1); });
