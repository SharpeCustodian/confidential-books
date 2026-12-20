/* Umbra Cash (ScopeLift): stealth payments on Ethereum and its L2s, older than ERC-5564 and with its own scheme.
   The sender picks a random number, encrypts it to the recipient's VIEWING key (XOR with sha256 of the ECDH point's
   x-coordinate) and pays the one-time address spendingPublicKey × randomNumber. The reader holds the viewing private key
   and the spending PUBLIC key: it recovers each random number and recognises the owner's addresses, and can spend
   nothing (that needs spendingPrivateKey × randomNumber).
   Tokens are held by the Umbra contract for the one-time address until withdrawn (TokenWithdrawal); ETH goes straight
   to the address. Every amount is read twice: the event's public amount, and the matching state change across the block
   (the contract's tokenPayments for tokens, the address's balance for ETH), from a second endpoint where one is given. */
import { secp256k1 } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha256";
import { Interface, getAddress } from "ethers";
import type { Evm } from "../../core/endpoint.js";
import type { PublicLog } from "../../core/history.js";
import { addressOf, toBytes, toHex } from "./keys.js";
import type { OwnMove } from "./read.js";

export const UMBRA = "0xFb2dc580Eed955B528407b4d36FfaFe3da685401";   // the same address on Ethereum and its L2s
/** The network's own coin, as Umbra writes it. */
export const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const I = new Interface([
    "event Announcement(address indexed receiver, uint256 amount, address indexed token, bytes32 pkx, bytes32 ciphertext)",
    "event TokenWithdrawal(address indexed receiver, address indexed acceptor, uint256 amount, address indexed token)",
    "function tokenPayments(address receiver, address token) view returns (uint256)",
]);

/** The random number an announcement carries, opened with the viewing key. Either parity of the ephemeral key gives the
 *  same x-coordinate of the shared point, so the announcement's x alone is enough. */
export function openRandom(viewingPrivateKey: Uint8Array, pkx: string, ciphertext: string): bigint {
    const shared = secp256k1.getSharedSecret(viewingPrivateKey, toBytes("0x02" + pkx.slice(2)), true);
    return BigInt(ciphertext) ^ BigInt(toHex(sha256(shared.slice(1))));
}
export const umbraAddress = (spendingPublicKey: Uint8Array, random: bigint) =>
    addressOf(secp256k1.ProjectivePoint.fromHex(spendingPublicKey).multiply(random % secp256k1.CURVE.n).toRawBytes(false));

const named = (logs: PublicLog[], event: string) => { const topic = I.getEvent(event)!.topicHash; return logs.filter(l => l.topics[0] === topic); };

/** The owner's one-time addresses among Umbra's logs: each announcement's random number opened with the viewing key, and
    the address it makes with the spending PUBLIC key compared with the announcement's receiver. Umbra takes any numbers for them: an
    announcement that makes no address is nobody's. */
export function findUmbra(logs: PublicLog[], viewingPrivateKey: Uint8Array, spendingPublicKey: Uint8Array): string[] {
    const mine = new Set<string>();
    for (const l of named(logs, "Announcement")) {
        const { pkx, ciphertext, receiver } = I.parseLog(l)!.args;
        let made = "";
        try { made = umbraAddress(spendingPublicKey, openRandom(viewingPrivateKey, pkx, ciphertext)); } catch { continue; }
        if (made.toLowerCase() === receiver.toLowerCase()) mine.add(getAddress(receiver));
    }
    return [...mine];
}

/** The owner's moves among Umbra's logs: payments in (Announcement) and withdrawals (TokenWithdrawal), each with its token
    (ETH as Umbra writes it, 0xEeee…EeE). `source` is where the logs were read. */
export function umbraMoves(logs: PublicLog[], addresses: string[], source: string): (OwnMove & { token: string })[] {
    const mine = new Set(addresses);
    return [...named(logs, "Announcement"), ...named(logs, "TokenWithdrawal")].map(l => {
        const { name, args } = I.parseLog(l)!, out = name === "TokenWithdrawal", amount = BigInt(args.amount);
        return { token: getAddress(args.token), via: getAddress(args.receiver), block: l.blockNumber, index: l.index, tx: l.transactionHash, movement: out ? "paid" : "received",
            party: out ? getAddress(args.acceptor) : "", amount: out ? -amount : amount, read: { what: out ? "withdrawal amount" : "announcement amount", how: "public event", source } } as const;
    }).filter(m => mine.has(m.via));
}

/** What a one-time address holds at a block: ETH itself, or a token as Umbra holds it for the address until withdrawn. */
export const umbraBalance = (b: Evm, umbra: string, token: string) => (address: string, block: number) =>
    token === ETH ? b.getBalance(address, block) : b.held<bigint>(I, umbra, "tokenPayments", [address, token], block, 0n);
