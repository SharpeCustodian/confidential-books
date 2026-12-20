/* Reading an account in a Tempo zone into movement/2 (spec/movement.md). A zone keeps amounts private by ACCESS, not by
   encryption: its redacted RPC answers a reader only about accounts it may read (the account itself, or an account that
   named it a reader with ZoneIdentity) and gives anyone else nothing; the operator sees everything. The reader signs in
   with its own short-lived token and holds no key of the account's.
   Every movement is read twice, both from the zone (its only endpoint is the operator's): the amount in the transfer
   log, and the step in the account's balance across the block (summed per block where it moves more than once). Moves
   between the account and its own public Tempo account show as a mint (a deposit into the zone) and a transfer to the
   zone's outbox (a withdrawal); Tempo's fee, taken in the same dollar, as a transfer to its fee manager. */
import { decodeFunctionResult, encodeFunctionData, erc20Abi, getAddress, hexToString, keccak256, toHex, zeroAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Actions, createClient, http, Store, Zone } from "viem/tempo";
import { AdapterError, reason } from "../../core/adapter.js";
import { Evm, type Abi } from "../../core/endpoint.js";
import { addressOf } from "../../core/evm.js";
import { bookMoves, type Move } from "../../core/ledger.js";
import { noted, units } from "../../core/spec.js";

export const OUTBOX = getAddress("0x1c00000000000000000000000000000000000002");       // the zone's outbox: withdrawals leave through it
export const FEE_MANAGER = getAddress("0xfeEC000000000000000000000000000000000000");  // Tempo's fee manager: fees go to it
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)")), WITH_MEMO = keccak256(toHex("TransferWithMemo(address,address,uint256,bytes32)"));
/** A payment's memo, 32 bytes with zeros after the text; undefined where it is empty, or is no text. */
const memoText = (memo: string) => { const t = hexToString(memo as Hex, { size: undefined }).replace(/\0+$/, ""); return t.includes("\uFFFD") ? undefined : noted(t); };

const ERC20: Abi = { encodeFunctionData: (functionName, args) => encodeFunctionData({ abi: erc20Abi, functionName, args } as never),
    decodeFunctionResult: (functionName, data) => [decodeFunctionResult({ abi: erc20Abi, functionName, data } as never)] };

/** The zone's redacted RPC, signed in as the reader with its own token (its own store: viem's default store holds one
    token per zone, shared by every client). The zone answers by who is asking, so every call names the reader. */
export async function signIn(o: { rpc: string; zoneChainId: number; tempoChainId: number; zoneId?: number; privateKey: Hex }): Promise<Evm> {
    const chain = Zone.from({ id: o.zoneChainId, name: `zone ${o.zoneChainId}`, sourceId: o.tempoChainId, rpcUrls: { default: { http: [o.rpc] } } });
    const store = Store.memory(), account = privateKeyToAccount(o.privateKey);
    // typed as the little the reader uses: viem's own zone client types are too deep for the compiler to check
    const client = createClient({ account, chain, transport: http(o.rpc, { store }) }) as unknown as { request(args: { method: string; params: unknown[] }): Promise<unknown> };
    await Actions.zone.signAuthorizationToken(client as never, { store, ...(o.zoneId !== undefined ? { zoneId: o.zoneId } : {}) } as never)
        .catch((e: Error) => { throw new AdapterError("access-refused", `the zone would not sign the reader in: ${reason(e)}`); });
    return new Evm(o.rpc, (method, params) => client.request({ method, params }), account.address);
}

/** The account's balance at a block, as the zone shows it to the reader; null when it shows the reader nothing. */
export const balanceAt = async (z: Evm, token: string, account: string, block: number): Promise<bigint | null> =>
    block < 0 ? 0n : await z.ask<bigint>(ERC20, token, "balanceOf", [account], block) ?? null;

interface One { grant: string; z: Evm; balances: Evm; token: string; account: string; asset: string; network: string; first: number; last: number }
/** One account's movements in the token, blocks `first` to `last`, with its balance before and after them. `names` says what money from or to
    an address is, where it is not simply paid or received. */
async function readToken(o: One, as: { rail: string; family: "observer" | "public"; visibility: "private" | "public"; how: string }, names: (out: boolean, other: string) => [Move["movement"], string] | undefined) {
    const { z, token } = o, account = getAddress(o.account), decimals = Number(await z.ask(ERC20, token, "decimals"));
    // a payment with a memo says so in an event of its own, beside its Transfer: the same transaction, parties and amount
    const at = (l: { transactionHash: string; topics: string[]; data: string }) => [l.transactionHash, l.topics[1], l.topics[2], BigInt(l.data)].join(" ").toLowerCase(), memos = new Map<string, string[]>();
    for (const l of await z.accountLogs(token, WITH_MEMO, account, o.first, o.last)) memos.set(at(l), [...(memos.get(at(l)) ?? []), l.topics[3]]);
    const moves: Move[] = (await z.accountLogs(token, TRANSFER, account, o.first, o.last)).flatMap(l => {
        const memo = memos.get(at(l))?.shift(), reference = memo && memoText(memo);
        const from = getAddress(addressOf(l.topics[1])), to = getAddress(addressOf(l.topics[2]));
        return (from === to ? [true, false] : [from === account]).map((out): Move => {
            const other = out ? to : from, [movement, party]: [Move["movement"], string] = from === to ? [out ? "to own account" : "from own account", ""]
                : out && to === FEE_MANAGER ? ["fee", "Tempo"] : names(out, other) ?? [out ? "paid" : "received", other];
            return { block: l.blockNumber, tx: l.transactionHash, movement, party, amount: (out ? -1n : 1n) * BigInt(l.data), ...(reference ? { reference } : {}),
                read: { what: "transfer log", how: as.how, source: z.host } };
        });
    });
    const r = await bookMoves(moves, { record: { network: o.network, rail: as.rail, family: as.family, visibility: as.visibility, account: `${o.network}:${account}`, asset: o.asset, grant: o.grant },
        decimals, first: o.first, last: o.last, timeOf: n => z.timeOf(n), balanceAt: n => balanceAt(o.balances, token, account, n), balance: { how: "the account's balance", source: o.balances.host } });
    return { ...r, decimals };
}
/** An account inside a zone: a mint is its deposit from the public chain, and what goes to the zone's outbox its withdrawal to there. */
export async function readZone(o: Omit<One, "balances">) {
    const { decimals, ...r } = await readToken({ ...o, balances: o.z }, { rail: "tempo", family: "observer", visibility: "private", how: "the zone's Transfer event, read with the reader's own sign-in" },
        (out, other) => !out && other === zeroAddress ? ["public to private", ""] : out && other === OUTBOX ? ["private to public", ""] : undefined);
    if (r.opening === null || r.closing === null) throw new AdapterError("access-refused", "the zone shows this reader nothing of the account: it was never named a reader, or was removed");
    return { movements: r.movements, opening: units(r.opening, decimals), closing: units(r.closing, decimals) };
}
/** An account on Tempo's public chain, which anyone can read. `portals`: the zones it has money in, each by its portal, which takes the
    account's deposits and pays its withdrawals: money between accounts of its own. */
export async function readPublic(o: One & { portals: string[] }) {
    const own = new Set(o.portals.map(p => getAddress(p)));
    const { decimals, ...r } = await readToken(o, { rail: "tempo-public", family: "public", visibility: "public", how: "the token's Transfer event" },
        (out, other) => own.has(getAddress(other)) ? [out ? "to own account" : "from own account", other] : !out && other === zeroAddress ? ["funded", ""] : undefined);
    if (r.opening === null || r.closing === null) throw new AdapterError("endpoint-failed", `the endpoint gives no balance of ${o.account} in ${o.token}`);
    return { movements: r.movements, opening: units(r.opening, decimals), closing: units(r.closing, decimals) };
}
