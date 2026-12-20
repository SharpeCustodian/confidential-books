/* A month on Aztec's LOCAL NETWORK (`aztec start --local-network`, Aztec 6.2): the funded test accounts Alice and Bob; a
   Token deployed by Alice; 1,000 minted to Alice privately; Alice pays Bob 250 privately; Bob pays her 50 privately; Alice
   moves 100 from her private balance to her public balance. Then Alice exports her account's PRIVACY KEYS (four privacy
   secret keys plus her public signing keys: Aztec's own export, which cannot spend) for the reader.
   Writes $OUT/scenario-aztec.json (the keys stay out of the repository).
     OUT=<scratch dir> npx tsx test/scenario.ts        (Node 26) */
import { writeFileSync } from "node:fs";
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded";
import { registerInitialLocalNetworkAccountsInWallet } from "@aztec-labs/wallets/testing";
import { TokenContract } from "@aztec-labs/noir-contracts.js/Token";
import { getInitialTestAccountsData } from "@aztec-labs/accounts/testing";
import { deriveKeys } from "@aztec-labs/stdlib/keys";

const NODE = process.env.AZTEC_NODE ?? "http://127.0.0.1:8080";
const log = (s: string) => console.log(new Date().toISOString().slice(11, 19), s);
const wallet = await EmbeddedWallet.create(NODE, { ephemeral: true });
const [alice, bob] = await registerInitialLocalNetworkAccountsInWallet(wallet);
log(`alice ${alice.toString().slice(0, 12)}…, bob ${bob.toString().slice(0, 12)}…`);
const pxe = (wallet as unknown as { pxe: any }).pxe;
const node = (wallet as unknown as { aztecNode: any }).aztecNode;
const fromBlock = Number(await node.getBlockNumber());

const deployed: any = await TokenContract.deploy(wallet, alice, "Test USD", "TUSD", 6).send({ from: alice });
const token: TokenContract = deployed.contract ?? deployed;
log(`token ${token.address.toString()}`);
await token.methods.mint_to_private(alice, 1000n * 10n ** 6n).send({ from: alice }); log("1,000 minted to alice privately");
await token.methods.transfer(bob, 250n * 10n ** 6n).send({ from: alice }); log("alice paid bob 250 privately");
await token.methods.transfer(alice, 50n * 10n ** 6n).send({ from: bob }); log("bob paid alice 50 privately");
await token.methods.transfer_to_public(alice, alice, 100n * 10n ** 6n, 0).send({ from: alice }); log("alice moved 100 to her public balance");
const toBlock = Number(await node.getBlockNumber());

// Alice's export for the reader: her four privacy secret keys, her PUBLIC message-signing and fallback keys, and her
// partial address. The PXE keeps most public keys only as hashes; the points come from the account's secret key, which
// the local network's test account data gives (a real wallet exports them itself).
const [aliceData] = await getInitialTestAccountsData();
const derived = await deriveKeys(aliceData.secret);
const complete = (await pxe.getRegisteredAccounts()).find((a: any) => a.address.equals(alice));
writeFileSync(`${process.env.OUT}/scenario-aztec.json`, JSON.stringify({ node: NODE, token: token.address.toString(), alice: alice.toString(), bob: bob.toString(),
    fromBlock, toBlock, partialAddress: complete.partialAddress.toString(),
    keys: { masterNullifierHidingSecretKey: derived.masterNullifierHidingSecretKey.toString(), masterIncomingViewingSecretKey: derived.masterIncomingViewingSecretKey.toString(),
        masterOutgoingViewingSecretKey: derived.masterOutgoingViewingSecretKey.toString(), masterTaggingSecretKey: derived.masterTaggingSecretKey.toString() },
    publicKeys: { masterMessageSigningPublicKey: derived.masterMessageSigningPublicKey.toString(), masterFallbackPublicKey: derived.masterFallbackPublicKey.toString() } }, null, 2));
log("scenario written");
process.exit(0);
