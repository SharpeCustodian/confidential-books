/* Reading an Aztec account's private token activity into movement/2 with its PRIVACY KEYS: the four master privacy secret
   keys (nullifier-hiding, incoming-viewing, outgoing-viewing, tagging) plus the account's PUBLIC message-signing and
   fallback keys. Aztec's own PXE accepts exactly these to register an account; in its words, they let a holder discover
   all the account's on-chain activity, notes and events included, and are insufficient to impersonate the account or
   spend its notes (that needs the account contract's signing key, which is never asked for).

   The reader runs its OWN PXE (an ephemeral embedded wallet against the Aztec node), registers the account with those
   keys, and reconstructs the account's movements from its NOTES: every note the keys discover (spent ones included),
   placed in the transaction that created it; and its nullifier, placed by the node's nullifier tree in the block that
   inserted it, then in that block's transaction. Per transaction, notes created less notes spent is the movement. The
   token's private Transfer events (delivered to the recipient only) name who paid the account. Every movement is also
   confirmed by the closing tie-out: the movements, over the account's whole history, must add up to its private balance
   (balance_of_private), which the reader's PXE computes over the notes the keys discover.

   The network is named by the node: aztec:<rollup version>. */
import { EmbeddedWallet } from "@aztec-labs/wallets/embedded";
import { TokenContract } from "@aztec-labs/noir-contracts.js/Token";
import { AztecAddress } from "@aztec-labs/stdlib/aztec-address";
import { Point } from "@aztec-labs/foundation/curves/grumpkin";
import { Fq, Fr } from "@aztec-labs/foundation/curves/bn254";
import { NoteStatus } from "@aztec-labs/stdlib/note";
import { MerkleTreeId } from "@aztec-labs/stdlib/trees";
import { deriveStorageSlotInMap } from "@aztec-labs/stdlib/hash";
import { AdapterError, isoSecond } from "../../core/adapter.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";

export interface PrivacyKeys {
    keys: { masterNullifierHidingSecretKey: string; masterIncomingViewingSecretKey: string; masterOutgoingViewingSecretKey: string; masterTaggingSecretKey: string };
    publicKeys: { masterMessageSigningPublicKey: string; masterFallbackPublicKey: string };
    partialAddress: string;
}

export interface AztecOptions extends PrivacyKeys {
    grant: string;
    node: string;
    token: string;
    account: string;
}

/** The account's whole private history in the token, each movement with the balance after it; the private balance now; and
    the time the history reaches. */
export async function readAztec(o: AztecOptions): Promise<{ movements: Movement[]; balance: string; tiesOut: boolean; network: string; decimals: number; tip: string; final?: string }> {
    const wallet = await EmbeddedWallet.create(o.node, { ephemeral: true });
    const pxe = (wallet as unknown as { pxe: any }).pxe, node = (wallet as unknown as { aztecNode: any }).aztecNode;
    const network = `aztec:${(await node.getNodeInfo()).rollupVersion}`;
    const me = AztecAddress.fromStringUnsafe(o.account);
    let complete;
    try {
        complete = await pxe.registerAccount({
            masterNullifierHidingSecretKey: Fq.fromString(o.keys.masterNullifierHidingSecretKey), masterIncomingViewingSecretKey: Fq.fromString(o.keys.masterIncomingViewingSecretKey),
            masterOutgoingViewingSecretKey: Fq.fromString(o.keys.masterOutgoingViewingSecretKey), masterTaggingSecretKey: Fq.fromString(o.keys.masterTaggingSecretKey),
            masterMessageSigningPublicKey: Point.fromString(o.publicKeys.masterMessageSigningPublicKey), masterFallbackPublicKey: Point.fromString(o.publicKeys.masterFallbackPublicKey),
        }, Fr.fromString(o.partialAddress));
    } catch { throw new AdapterError("material-refused", "the material is not an account's privacy keys (Aztec's export, without the signing key)"); }
    if (!complete.address.equals(me)) throw new AdapterError("material-refused", "these keys and partial address are another account's");
    const tokenAddr = AztecAddress.fromStringUnsafe(o.token);
    const instance = await node.getContract(tokenAddr);
    if (!instance) throw new AdapterError("request-invalid", `there is no contract at ${o.token}`);
    await wallet.registerContract(instance, TokenContract.artifact);
    const token = await TokenContract.at(tokenAddr, wallet);
    // the token's decimals, as it stores them (public storage)
    const d = Number(BigInt((await node.getPublicStorageAt("latest", tokenAddr, TokenContract.storage.decimals.slot)).toString()));
    // every read comes from the one node (the PXE's balance included: it computes over the node's data); a host, not a URL
    const source = new URL(o.node).host;

    const timeOf = async (block: number): Promise<string> => {
        const at = (await node.getBlockData(block))?.header?.globalVariables?.timestamp;
        if (at === undefined) throw new AdapterError("endpoint-failed", `the node gave no time for block ${block}`);
        return isoSecond(Number(at));
    };
    // the time the read reaches, taken before the notes are discovered, so that it is never overstated
    const latest = Number(await node.getBlockNumber()), tip = await timeOf(latest);
    // a block not yet settled on Ethereum can still be undone
    const settled = Number((await node.getChainTips().catch(() => null))?.finalized?.block?.number ?? NaN), final = settled < latest ? await timeOf(Math.max(1, settled)) : undefined;

    // the account's notes, spent ones included, as its keys discover them
    const notes: any[] = await pxe.debug.getNotes({ contractAddress: tokenAddr, scopes: [me], owner: me, status: NoteStatus.ACTIVE_OR_NULLIFIED });
    const effectsOf = new Map<number, any[]>();
    const blockEffects = async (n: number) => {
        if (!effectsOf.has(n)) {
            const b: any = await node.getBlock(n, { includeTransactions: true });
            const txs = b?.body?.txEffects ?? b?.txEffects ?? b?.transactions ?? [];
            effectsOf.set(n, txs.map((t: any) => t.txEffect ?? t.data ?? t));
        }
        return effectsOf.get(n)!;
    };
    type T = { block: number; created: bigint; spent: bigint };
    const byTx = new Map<string, T>();
    const at = (tx: string, block: number) => { if (!byTx.has(tx)) byTx.set(tx, { block, created: 0n, spent: 0n }); return byTx.get(tx)!; };
    const value = (n: any) => BigInt(n.note.items[0].toString());
    for (const n of notes) at(n.txHash.toString(), Number((await node.getTxEffect(n.txHash))?.l2BlockNumber ?? n.l2BlockNumber)).created += value(n);
    // where each note was spent: the node's nullifier tree gives the block that inserted its nullifier; that block's
    // transaction with the nullifier is the spend
    const nullifiers = notes.map(n => n.siloedNullifier);
    const found: ({ l2BlockNumber: number } | undefined)[] = nullifiers.length ? await node.findLeavesIndexes("latest", MerkleTreeId.NULLIFIER_TREE, nullifiers) : [];
    for (const [i, f] of found.entries()) {
        if (!f) continue;
        const blk = Number(f.l2BlockNumber);
        const eff = (await blockEffects(blk)).find((e: any) => (e.nullifiers as any[]).some(x => x.toString() === nullifiers[i].toString()));
        if (!eff) throw new AdapterError("endpoint-failed", `the node's block ${blk} does not hold the nullifier its tree places there`);
        at(eff.txHash.toString(), blk).spent += value(notes[i]);
    }
    // who paid the account, where a private Transfer event names them (events are delivered to the recipient)
    const events: any[] = await wallet.getPrivateEvents(TokenContract.events.Transfer as never, { contractAddress: tokenAddr, scopes: [me], fromBlock: 1, toBlock: latest + 1 } as never);
    const paid = new Map<string, { from: Set<string>; amount: bigint }>();
    for (const { metadata, event } of events) {
        const tx = metadata.txHash.toString(), p = paid.get(tx) ?? { from: new Set<string>(), amount: 0n };
        paid.set(tx, { from: p.from.add(event.from.toString()), amount: p.amount + BigInt(event.amount.toString()) });
    }
    const payload: any = await token.methods.balance_of_private(me).request();
    const res: any = await wallet.executeUtility(payload.calls?.[0] ?? payload, { scopes: [me] });
    const bal = BigInt((Array.isArray(res.result) ? res.result[0] : res.result)?.toString() ?? "0");

    // the account's public balance of the token, from public storage (the token's public_balances map)
    const pubSlot = await deriveStorageSlotInMap(TokenContract.storage.public_balances.slot, me);
    const publicAt = async (block: number) => BigInt((await node.getPublicStorageAt(block, tokenAddr, pubSlot)).toString());
    const asset = `${network}/token:${tokenAddr.toString()}`, account = `${network}:${me.toString()}`;
    let running = 0n;
    const out: Movement[] = [];
    for (const [tx, t] of [...byTx.entries()].sort((x, y) => x[1].block - y[1].block)) {
        const net = t.created - t.spent;
        if (net === 0n) continue;
        running += net;
        const came = net > 0n ? paid.get(tx) : undefined;
        // what the account's PUBLIC token balance gained or lost by as much in the same block moved between the two; any other
        // decrease paid someone privately, and any other increase was received, from whom the event names, where it was delivered
        const pubStep = came ? 0n : (await publicAt(t.block)) - (await publicAt(t.block - 1)), own = pubStep === -net;
        const movement: Movement["movement"] = net > 0n ? (own ? "public to private" : "received") : own ? "private to public" : "paid";
        const reads: Read[] = [{ what: "notes created less notes spent", how: "the account's notes and their nullifiers, discovered by the reader's own PXE with the privacy keys", amount: units(net, d), source },
            // the event's own amount, where nothing the account spent is in the same transaction
            ...(came && t.spent === 0n ? [{ what: "private Transfer event", how: "delivered to the account, decrypted with its keys", amount: units(came.amount, d), source }] : []),
            ...(own ? [{ what: "public balance step", how: `the account's public token balance across block ${t.block} (public storage)`, amount: units(-pubStep, d), source }] : [])];
        out.push({ version: "movement/2", network, rail: "aztec", family: "view", account, asset, time_utc: await timeOf(t.block),
            block: String(t.block), transaction: tx, movement, visibility: "private", party: own ? "" : came?.from.size === 1 ? [...came.from][0] : "hidden", amount: units(net, d),
            balance_after: units(running, d), matched: "-", grant: o.grant, reads, checks: "" });
    }
    // the closing tie-out confirms every movement
    const tiesOut = running === bal;
    for (const m of out) {
        if (tiesOut) { m.reads.push({ what: "private balance", how: "balance_of_private, computed by the reader's PXE over the notes the keys discover, equals the movements added up", amount: m.amount, source, of: "total" }); m.checks = checkReads(m.reads); }
        else m.checks = `COULD NOT CONFIRM: the movements add up to ${units(running, d)}; the private balance is ${units(bal, d)}`;
    }
    return { movements: out, balance: units(bal, d), tiesOut, network, decimals: d, tip, final };
}
