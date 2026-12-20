/* Reading an account of a COTI private token (PrivateERC20 on the gcEVM) into movement/2, with the AES key of the address
   its amounts are encrypted to: the account's own (its "account encryption address" by default), or a reader's address
   the account named with setAccountEncryptionAddress. An AES key decrypts and signs nothing (the signing key is separate).

   Every Transfer event carries the amount twice: once encrypted to the sender's encryption address, once to the
   receiver's. Each movement is read twice: the event's ciphertext for the account's side, and the step in the account's
   encrypted balance across the block (from the second endpoint when given). Several of the account's movements in one
   block share the step. Setting a new encryption address re-encrypts the balance to it at once (allowances wait for their
   next change), so where a read begins at such a change, its opening balance is read there, re-encrypted.

   COTI's ciphertexts carry no integrity check: a wrong key decrypts to a wrong number, not an error. Values above the
   token's range are taken as not this key's, and the two reads cannot agree by chance. */
import { Interface, getAddress } from "ethers";
import { decryptUint256 } from "@coti-io/coti-sdk-typescript";
import type { Evm } from "../../core/endpoint.js";
import { bookMoves, sidesOf } from "../../core/ledger.js";

export const TOKEN = new Interface([
    "event Transfer(address indexed from, address indexed to, (uint256 ciphertextHigh, uint256 ciphertextLow) senderValue, (uint256 ciphertextHigh, uint256 ciphertextLow) receiverValue)",
    "event AccountEncryptionAddressSet(address indexed account, address indexed newAddress)",
    "function decimals() view returns (uint8)",
    "function balanceOf(address) view returns ((uint256 ciphertextHigh, uint256 ciphertextLow))",
]);
const LIMIT = 1n << 128n;   // amounts and balances of a real token sit far below this; a wrong key lands above it

type Ct = { ciphertextHigh: bigint; ciphertextLow: bigint };
/** A ciphertext opened with an AES key: null when it is not this key's (the number it gives is out of range). */
export function openCt(ct: Ct, key: string): bigint | null {
    if (BigInt(ct.ciphertextHigh) === 0n && BigInt(ct.ciphertextLow) === 0n) return 0n;
    const v = decryptUint256({ ciphertextHigh: BigInt(ct.ciphertextHigh), ciphertextLow: BigInt(ct.ciphertextLow) } as never, key.replace(/^0x/, ""));
    return v < LIMIT ? v : null;
}

/** A transfer of the account's, with its amount as each side may read it. */
export interface Transfer { block: number; tx: string; from: string; to: string; sent: Ct; received: Ct }
/** The account's transfers from one block to another, in order. */
export async function transfersOf(a: Evm, token: string, account: string, first: number, last: number): Promise<Transfer[]> {
    return (await a.accountLogs(token, TOKEN.getEvent("Transfer")!.topicHash, account, first, last)).map(l => {
        const e = TOKEN.parseLog(l)!.args;
        return { block: l.blockNumber, tx: l.transactionHash, from: getAddress(e.from), to: getAddress(e.to), sent: e.senderValue, received: e.receiverValue };
    });
}

/** The account's movements from the transfers between two blocks, with its balance before and after them: null where it was
    encrypted to another address. */
export async function readCoti(o: { endpoints: [Evm, Evm]; network: string; asset: string; token: string; account: string; aesKey: string; transfers: Transfer[]; first: number; last: number; grant: string }) {
    const [a, b] = o.endpoints, decimals = Number(await a.ask(TOKEN, o.token, "decimals"));
    const moves = await sidesOf(o.account, o.transfers, async (t, out) => openCt(out ? t.sent : t.received, o.aesKey), { mint: "funded", burn: "paid" },
        { what: "transfer amount", how: "the event's ciphertext for the account, opened with the AES key", source: a.host });
    return { decimals, ...await bookMoves(moves, {
        record: { network: o.network, rail: "coti", family: "decrypt", account: `${o.network}:${o.account}`, asset: o.asset, grant: o.grant },
        decimals, first: o.first, last: o.last, timeOf: n => a.timeOf(n),
        balanceAt: async n => openCt(await b.held<Ct>(TOKEN, o.token, "balanceOf", [o.account], n, { ciphertextHigh: 0n, ciphertextLow: 0n }), o.aesKey),
        balance: { how: "the account's encrypted balance, opened with the AES key,", source: b.host },
        closedBefore: "the balance before it does not open with this key: it was encrypted to another address" }) };
}
