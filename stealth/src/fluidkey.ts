/* Fluidkey: stealth Safe accounts on Ethereum and its L2s. Nothing is announced on chain: each one-time account is
   derived from the owner's keys and a counter.
     ephemeral key  = the viewing key's BIP-32 child at m/5564'/0' then /c1'/c2'/0'/parent'/nonce'  (c1, c2 from the coin type)
     one-time signer = spendingPublicKey × keccak(ECDH(ephemeral key, spendingPublicKey))
     the account    = the Safe (version 1.3.0, one signer, threshold 1) that signer would own, at its CREATE2 address
   so the reader, holding the viewing PRIVATE key and the spending PUBLIC key, walks the counter and lists the owner's
   accounts; it can sign nothing (the signer's key needs the spending private key). The walk stops after `gap` unused
   numbers in a row, as wallets do for HD addresses. Every transfer to or from the accounts is then booked by the shared
   stealth booking: each amount read twice (the transfer's log, and the account's balance step across the block). */
import { secp256k1 } from "@noble/curves/secp256k1";
import { HDKey } from "@scure/bip32";
import { AbiCoder, Interface, concat, getAddress, getCreate2Address, keccak256, solidityPackedKeccak256 } from "ethers";
import type { Evm } from "../../core/endpoint.js";
import { addressOf } from "./keys.js";
import { tokenBalance } from "./read.js";

// Safe 1.3.0, canonical deployments (the same addresses on every chain Safe supports)
export const SAFE = {
    factory: "0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2",
    singleton: "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552",
    fallbackHandler: "0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4",
    // the proxy's creation code (GnosisSafeProxy, 1.3.0), as the factory deploys it
    proxyCreationCode: "0x608060405234801561001057600080fd5b506040516101e63803806101e68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea2646970667358221220d1429297349653a4918076d650332de1a1068c5f3e07c5c82360c277770b955264736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564",
};
const SAFE_SETUP = new Interface(["function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)"]);
const ZERO = "0x0000000000000000000000000000000000000000";

/** The viewing key's node for Fluidkey (m/5564'/node'). */
export const viewingNode = (viewingPrivateKey: Uint8Array, node = 0) => HDKey.fromMasterSeed(viewingPrivateKey).derive(`m/5564'/${node}'`);

/** The ephemeral private key for one counter value. Fluidkey uses chain id 0 by default: the same accounts on every chain. */
export function ephemeralKey(node: HDKey, nonce: bigint, chainId = 0): Uint8Array {
    const coin = ((0x80000000 | chainId) >>> 0).toString(16).padStart(8, "0");
    const MAX = 0xfffffffn;
    const parent = nonce > MAX ? nonce / (MAX + 1n) : 0n, n = nonce > MAX ? nonce % (MAX + 1n) : nonce;
    return node.derive(`m/${parseInt(coin.slice(0, 1), 16)}'/${parseInt(coin.slice(1), 16)}'/0'/${parent}'/${n}'`).privateKey!;
}

/** The one-time signer for an ephemeral key: spendingPublicKey × keccak(x‖y of the shared point). */
export function signerAddress(spendingPublicKey: Uint8Array, ephemeral: Uint8Array): string {
    const shared = secp256k1.getSharedSecret(ephemeral, spendingPublicKey, false);
    const h = BigInt(keccak256(shared.slice(1))) % secp256k1.CURVE.n;
    return addressOf(secp256k1.ProjectivePoint.fromHex(spendingPublicKey).multiply(h).toRawBytes(false));
}

/** The Safe a single signer would own, at its counterfactual address (salt nonce 0). */
export function safeAddress(signer: string): string {
    const initializer = SAFE_SETUP.encodeFunctionData("setup", [[signer], 1, ZERO, "0x", SAFE.fallbackHandler, ZERO, 0, ZERO]);
    const salt = solidityPackedKeccak256(["uint256", "uint256"], [keccak256(initializer), 0]);
    return getCreate2Address(SAFE.factory, salt, keccak256(concat([SAFE.proxyCreationCode, AbiCoder.defaultAbiCoder().encode(["address"], [SAFE.singleton])])));
}

/** The owner's accounts in order, with the counter that made each. */
export function fluidkeyAccounts(viewingPrivateKey: Uint8Array, spendingPublicKey: Uint8Array, from: number, to: number, derivationChainId = 0) {
    const node = viewingNode(viewingPrivateKey);
    const out: { nonce: number; signer: string; safe: string }[] = [];
    for (let i = from; i < to; i++) { const signer = signerAddress(spendingPublicKey, ephemeralKey(node, BigInt(i), derivationChainId)); out.push({ nonce: i, signer, safe: safeAddress(signer) }); }
    return out;
}

/** The owner's used accounts, whenever they were used: the counter is walked in batches, and the walk stops after `gap`
    unused accounts in a row, as Fluidkey's own app does. An account that was ever paid still holds what it was paid, or
    was deployed to move it (a Safe that is not there can move nothing): so it is used if it holds any of the tokens or
    ETH at `last`, or has code. */
export async function findFluidkey(a: Evm, o: { tokens: string[]; viewingPrivateKey: Uint8Array; spendingPublicKey: Uint8Array; last: number;
    derivationChainId?: number; gap?: number; maxNonce?: number }): Promise<{ nonce: number; safe: string }[]> {
    const gap = o.gap ?? 20, max = o.maxNonce ?? 100_000, batch = 20;
    const used: { nonce: number; safe: string }[] = [];
    let idle = 0;
    const isUsed = async (safe: string) => {
        if ((await a.getCode(safe, o.last)) !== "0x" || (await a.getBalance(safe, o.last)) > 0n) return true;
        for (const token of o.tokens) if ((await tokenBalance(a, token)(safe, o.last)) > 0n) return true;
        return false;
    };
    for (let start = 0; idle < gap && start < max; start += batch) {
        const accts = fluidkeyAccounts(o.viewingPrivateKey, o.spendingPublicKey, start, Math.min(max, start + batch), o.derivationChainId);
        for (const { nonce, safe } of accts.map(x => ({ nonce: x.nonce, safe: getAddress(x.safe) }))) {
            if (await isUsed(safe)) { used.push({ nonce, safe }); idle = 0; }
            else idle++;
            if (idle >= gap) break;
        }
    }
    return used;
}
