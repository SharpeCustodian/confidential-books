/* Reading a Railgun private balance into movement/2 with its SHAREABLE VIEWING KEY: a view-only wallet that decrypts every
   note the account sends or receives and can spend nothing (spending needs the spending key, which the viewing key does
   not contain). Built on Railgun's own engine (MIT).

   Movements and their reads:
     shield    (public into the private balance; Railgun keeps a fee, 0.25% on its deployments): the note plus the fee,
               against what left the shielding wallet in that transaction (the note into Railgun's pool, the fee straight
               to Railgun's treasury), from the second endpoint. Booked gross, with the fee as a fee.
     paid      the amount in the note sent, against the notes the payment spent less the change it returned (and any
               broadcaster fee).
     received  the note received, against the closing tie-out: the movements added up must equal what the account's
               unspent notes hold.
     unshield  (the private balance out to a public address): the note's amount, against the token transfers to that
               address in the transaction (from the second endpoint); the unshield fee, against what the pool sent to
               Railgun's treasury.
   A note made before a period can be spent in it, so the wallet is read from the pool's start and the adapter cuts the
   period out of it.

   Railgun accounts are not EVM addresses: the account is railgun:<chain id>:<0zk address>, on the network
   railgun:<chain id>, and an ERC-20 held in the pool is railgun:<chain id>/erc20:<token>. */
import { ethers } from "ethers";
import { w, isRoot, startEngine, TXV, NETWORK_CONFIG, type NetworkName } from "./engine.js";
import { AdapterError } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import { addressOf } from "../../core/evm.js";
import { contractLogs, type LogsOf } from "../../core/history.js";
import { checkReads, noted, units, type Movement, type Read } from "../../core/spec.js";

export interface RailgunOptions {
    grant: string;
    network: NetworkName;
    endpoints: [Evm, Evm];           // the pool's; the public token transfers'
    url: string;                     // the first endpoint's address, for Railgun's engine
    viewingKey: string;              // the shareable viewing key
    address: string;                 // the account it must open
    token: string; asset: string;    // the token read, and the asset as the grant names it
    last: number;                    // the last block read
    state?: string;                  // where the pool's history is kept between reads
}

const dbg = (m: string) => { if (process.env.RAILGUN_DEBUG) console.error(`[reader] ${m}`); };
const POOL = new ethers.Interface(["function treeNumber() view returns (uint256)", "function nextLeafIndex() view returns (uint256)"]);
const ERC20 = new ethers.Interface(["function decimals() view returns (uint8)"]), TRANSFER = ethers.id("Transfer(address,address,uint256)");
const lc = (s?: unknown) => String(s ?? "").toLowerCase();

/** Every log of a network's pool, from the block Railgun deployed it in. */
export const poolLogs = (network: NetworkName): LogsOf => ({ network: `railgun:${NETWORK_CONFIG[network].chain.id}`, contract: ethers.getAddress(NETWORK_CONFIG[network].proxyContract),
    begins: async () => ({ block: NETWORK_CONFIG[network].deploymentBlock ?? 0, whole: true }) });

/** Every movement of the account's balance of one token, from the pool's start to the present, each with the balance after
    it; and the balance the movements make against what the account's unspent notes hold. */
export async function readRailgun(o: RailgunOptions): Promise<{ movements: Movement[]; decimals: number; made: string; held: string }> {
    const [a, second] = o.endpoints, pool = lc(NETWORK_CONFIG[o.network].proxyContract), fromBlock = NETWORK_CONFIG[o.network].deploymentBlock ?? 0;
    // how many notes the contract holds at that block, asked now: an endpoint soon forgets a past state
    const there = await Promise.all(["treeNumber", "nextLeafIndex"].map(f => a.ask<bigint>(POOL, pool, f, [], o.last)));
    if (there.some(n => n === undefined)) throw new AdapterError("endpoint-failed", `${pool} does not answer as Railgun's pool`);
    const logs = await contractLogs(a, { ...poolLogs(o.network), last: o.last, state: o.state });
    dbg(`${logs.length} logs; starting the engine`);
    const chain = await startEngine(o.network, [o.url], { logs, last: o.last });
    const view = await w.createViewOnlyRailgunWallet(ethers.hexlify(ethers.randomBytes(32)).slice(2), o.viewingKey, { [o.network]: fromBlock } as never)
        .catch(() => { throw new AdapterError("material-refused", "the material is not a Railgun shareable viewing key"); });
    const wal = w.walletForID(view.id);
    if (wal.getAddress() !== o.address) throw new AdapterError("material-refused", "this viewing key opens another wallet, not the grant's account");
    // The engine starts a background scan when the provider loads; refreshBalances returns at once while one is running
    // ("Already scanning"). Wait for it to end, then run one more scan, which refreshBalances awaits to the end, the
    // wallet's decryption included. (The SDK's completion event is not relied on: it does not fire for a view-only wallet
    // on every network.)
    const tree = w.getEngine().getUTXOMerkletree(TXV, chain);
    for (const t0 = Date.now(); tree.isScanning; ) { if (Date.now() - t0 > 15 * 60_000) throw new Error("the pool scan did not finish in 15 minutes"); await new Promise(r => setTimeout(r, 500)); }
    await w.refreshBalances(chain, [view.id]);
    dbg("scan done");
    // The engine only logs a scan that failed, and both the movements and the balance they are set against would then come from
    // the same part of the pool. It has checked each tree against the contract; this checks that none of the notes is missing.
    const [trees, leaves] = there.map(Number), { tree: last, index } = await tree.getLatestTreeAndIndex();
    if (last < trees || (last === trees && index + 1 < leaves)) throw new AdapterError("endpoint-failed", `not all of the pool was read: tree ${last} to note ${index + 1}, and the contract is at tree ${trees}, note ${leaves}`);
    for (let n = 0; n <= last; n++) {
        const at = await tree.getLatestIndexForTree(n);
        if (at >= 0 && !(await isRoot(chain, n, at, await tree.getRoot(n)))) throw new AdapterError("endpoint-failed", `the pool as it was read is not the contract's: the root of tree ${n} is another`);
    }
    const hist = (await w.getWalletTransactionHistory(chain, view.id, fromBlock)).sort((x, y) => (x.blockNumber ?? 0) - (y.blockNumber ?? 0));
    const token = lc(o.token);
    const decimals = Number(await second.ask<bigint>(ERC20, o.token, "decimals") ?? (() => { throw new AdapterError("request-invalid", `${o.token} is not an ERC-20`); })());
    const u = (n: bigint) => units(n, decimals);

    const txos = await wal.TXOs(TXV, chain) as unknown as { spendtxid?: string; note?: { value?: bigint | string; tokenData?: { tokenAddress: string } } }[];
    const bare = (tx?: string) => lc(tx).replace(/^0x/, "");
    const spentIn = (tx: string) => txos.filter(t => bare(t.spendtxid) === bare(tx) && lc(t.note?.tokenData?.tokenAddress) === token).reduce((s, t) => s + BigInt(t.note?.value ?? 0), 0n);
    const publicTransfers = async (tx: string) => (await second.receipt(tx)).logs.filter(l => lc(l.address) === token && l.topics[0] === TRANSFER)
        .map(l => ({ from: lc(addressOf(l.topics[1])), to: lc(addressOf(l.topics[2])), amount: BigInt(l.data) }));
    const ours = <T extends { tokenAddress: string }>(all: T[] | undefined) => (all ?? []).filter(x => lc(x.tokenAddress) === token);

    const network = `railgun:${chain.id}`, movements: Movement[] = [], waiting: Movement[] = [];
    let running = 0n;
    for (const h of hist) {
        const block = h.blockNumber ?? (() => { throw new AdapterError("endpoint-failed", `Railgun's engine gave no block for ${h.txid}`); })();
        const push = async (movement: Movement["movement"], party: string, amount: bigint, reads: Read[], memo?: string) => {
            const reference = noted(memo);
            running += amount;
            const m: Movement = { version: "movement/2", network, rail: "railgun", family: "view", account: `${network}:${o.address}`, asset: o.asset, time_utc: await a.timeOf(block), block: String(block),
                transaction: h.txid, movement, visibility: "private", party, amount: u(amount), balance_after: u(running), matched: "-", ...(reference ? { reference } : {}), grant: o.grant, reads, checks: checkReads(reads) };
            movements.push(m);
            if (reads.length < 2) waiting.push(m);
        };
        const note = (what: string, amount: bigint): Read => ({ what, how: "decrypted note", amount: u(amount), source: a.host });
        const logs = (what: string, where: string, amount: bigint, several = false): Read => ({ what, how: `token Transfer logs in the ${where} transaction`, amount: u(amount), source: second.host, ...(several ? { of: "total" as const } : {}) });
        const came = ours(h.receiveERC20Amounts), shielded = (r: { shieldFee?: string }) => h.category === "ShieldERC20s" || r.shieldFee !== undefined, shields = came.filter(shielded);
        const [grossAll, feeAll] = [shields.reduce((s, r) => s + BigInt(r.amount) + BigInt(r.shieldFee ?? 0), 0n), shields.reduce((s, r) => s + BigInt(r.shieldFee ?? 0), 0n)];
        // what is seen of all the transaction's shields confirms each of them, where it is what they come to
        const part = (own: bigint, all: bigint, seen: bigint) => seen === all ? own : seen, together = shields.length > 1 ? `, its ${shields.length} shields together` : "";
        for (const r of came) {
            const amount = BigInt(r.amount);
            if (!shielded(r)) { await push("received", r.senderAddress || "hidden", amount, [note("note received", amount)], r.memoText); continue; }
            const fee = BigInt(r.shieldFee ?? 0);
            // the shielding wallet: whoever paid the note into the pool; what left it went to the pool and the treasury
            const transfers = await publicTransfers(h.txid), shielder = transfers.find(t => t.to === pool)?.from, left = transfers.filter(t => t.from === shielder);
            const out = left.reduce((s, t) => s + t.amount, 0n), aside = left.filter(t => t.to !== pool).reduce((s, t) => s + t.amount, 0n);
            await push("public to private", shielder ? ethers.getAddress(shielder) : "", amount + fee, [note("shielded note plus fee", amount + fee), logs(`public transfer out of the shielding wallet${together}`, "shield", part(amount + fee, grossAll, out), shields.length > 1)]);
            if (fee) await push("fee", "Railgun", -fee, [note("shield fee", -fee), logs(`public transfer from the shielding wallet, not into the pool${together}`, "shield", -part(fee, feeAll, aside), shields.length > 1)]);
        }
        const sent = ours(h.transferERC20Amounts), broadcast = ours(h.broadcasterFeeERC20Amount ? [h.broadcasterFeeERC20Amount] : []).reduce((s, x) => s + BigInt(x.amount), 0n);
        const unshielded = ours(h.unshieldERC20Amounts), change = ours(h.changeERC20Amounts).reduce((s, c) => s + BigInt(c.amount), 0n);
        // what left the balance, by the notes spent less the change returned: the second read of a payment sent alone
        const lone = sent.length === 1 && !unshielded.length ? [{ what: "notes spent less change", how: "the account's own notes spent in this transaction, less the change note and any broadcaster's fee", amount: u(-(spentIn(h.txid) - change - broadcast)), source: a.host }] : [];
        for (const t of sent) await push("paid", t.recipientAddress || "hidden", -BigInt(t.amount), [note("note sent", -BigInt(t.amount)), ...lone], t.memoText);
        if (broadcast) await push("fee", "broadcaster", -broadcast, [note("broadcaster fee", -broadcast)]);
        for (const x of unshielded) {
            const amount = BigInt(x.amount), fee = BigInt(x.unshieldFee ?? 0), transfers = (await publicTransfers(h.txid)).filter(t => t.from === pool);
            const there = transfers.filter(t => t.to === lc(x.recipientAddress)).reduce((s, t) => s + t.amount, 0n), aside = transfers.filter(t => t.to !== lc(x.recipientAddress)).reduce((s, t) => s + t.amount, 0n);
            await push("private to public", x.recipientAddress ?? "", -amount, [note("unshielded note", -amount), logs("public transfer to the unshield's address", "unshield", -there)]);
            if (fee) await push("fee", "Railgun", -fee, [note("unshield fee", -fee), logs("token sent from Railgun's pool to its treasury", "unshield", -aside)]);
        }
    }

    // the closing tie-out: the movements added up must equal what the unspent notes hold
    const held = await w.balanceForERC20Token(TXV, wal, o.network, o.token, false);
    for (const m of waiting) {
        if (held === running) m.reads.push({ what: "closing balance", how: "the account's unspent notes equal the movements added up", amount: m.amount, source: a.host, of: "total" });
        m.checks = held === running ? checkReads(m.reads) : `COULD NOT CONFIRM: the movements add up to ${u(running)}; the unspent notes hold ${u(held)}`;
    }
    return { movements, decimals, made: u(running), held: u(held) };
}
export { NETWORK_CONFIG };
