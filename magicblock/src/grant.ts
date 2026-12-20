/* The grant: the account's owner names the reader a read-only member of the permission record that MagicBlock's private
   network checks before it shows the account to anyone. The record belongs to the account's ephemeral token account
   (deriveEphemeralAta(owner, mint)) and lives on Solana; the owner, its authority, signs an update that replaces the
   member list. The reader's flags let it see the account and its transactions; without AUTHORITY it can change nothing.
   Revoking is the same update without the reader. On devnet the private network follows an
   update within about twenty seconds, and the update costs only Solana's fee (the record has room for members). */
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { createUpdatePermissionInstruction, deriveEphemeralAta, deserializePermission, permissionPdaFromAccount, type Member,
    ACCOUNT_SIGNATURES_FLAG, TX_BALANCES_FLAG, TX_LOGS_FLAG, TX_MESSAGE_FLAG } from "@magicblock-labs/ephemeral-rollups-sdk";

export const READ_FLAGS = TX_LOGS_FLAG | TX_BALANCES_FLAG | TX_MESSAGE_FLAG | ACCOUNT_SIGNATURES_FLAG;

export function permissionRecord(owner: PublicKey, mint: PublicKey): PublicKey {
    return permissionPdaFromAccount(deriveEphemeralAta(owner, mint)[0]);
}

/** The members the private network checks for this account, as Solana holds them now; null where it has no record. */
export async function members(base: Connection, owner: PublicKey, mint: PublicKey): Promise<Member[] | null> {
    const info = await base.getAccountInfo(permissionRecord(owner, mint));
    return info && (deserializePermission(info.data).members ?? []);
}

/** The owner's update, unsigned: the members as they are, the reader removed, and for a grant added back read-only. */
export async function permissionUpdate(base: Connection, owner: PublicKey, mint: PublicKey, reader: PublicKey, mode: "grant" | "revoke"): Promise<Transaction> {
    if (reader.equals(owner)) throw new Error("the reader must be another key than the owner's");
    const now = await members(base, owner, mint);
    if (!now) throw new Error("no permission record: the account has not moved this token into MagicBlock's private network");
    const list = now.filter(m => !m.pubkey.equals(reader));
    if (mode === "grant") list.push({ pubkey: reader, flags: READ_FLAGS });
    const [eata] = deriveEphemeralAta(owner, mint);
    const tx = new Transaction().add(createUpdatePermissionInstruction({ authority: [owner, true], permissionedAccount: [eata, false] }, { members: list }));
    tx.feePayer = owner;
    tx.recentBlockhash = (await base.getLatestBlockhash()).blockhash;
    return tx;
}

export async function isReader(base: Connection, owner: PublicKey, mint: PublicKey, reader: PublicKey): Promise<boolean> {
    return (await members(base, owner, mint) ?? []).some(m => m.pubkey.equals(reader) && (m.flags & READ_FLAGS) === READ_FLAGS);
}
