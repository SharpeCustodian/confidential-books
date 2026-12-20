/* Railgun's own engine (@railgun-community/wallet, MIT), started for one network. The engine keeps its database in
   memory; proving artifacts are cached in ./artifacts.

   Left to itself the engine asks Railgun's indexers for the pool's history, and syncs a second tree that only Proof of
   Innocence uses. The reader gives it the pool's events instead, as its own endpoint served them (and as they are kept between
   reads, spec/history.md), and leaves the second tree alone: it reads and proves nothing. The engine's own code turns the logs
   into its events, the older kinds included, and checks the tree they make against the contract. */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import memdown from "memdown";
import { JsonRpcProvider, ZeroAddress } from "ethers";
import * as w from "@railgun-community/wallet";
import { NETWORK_CONFIG, NetworkName, TXIDVersion } from "@railgun-community/shared-models";
import type { PublicLog } from "../../core/history.js";

export { w, NetworkName, NETWORK_CONFIG };
export const TXV = TXIDVersion.V2_PoseidonMerkle;
const ART = path.join(import.meta.dirname, "..", "artifacts");

const store = new w.ArtifactStore(
    async (p: string) => (fs.existsSync(path.join(ART, p)) ? fs.readFileSync(path.join(ART, p)) : null),
    async (dir: string, p: string, item: string | Uint8Array) => { fs.mkdirSync(path.join(ART, dir), { recursive: true }); fs.writeFileSync(path.join(ART, p), item); },
    async (p: string) => fs.existsSync(path.join(ART, p)),
);

/** Every log of the pool's contract, in order, from its beginning to block `last`. */
export interface Pool { logs: PublicLog[]; last: number }

let started = false;
/** Start the engine on a network. With `pool` it is given the pool's history and asks no one else for it. */
export async function startEngine(network: NetworkName, rpcs: string[], pool?: Pool) {
    if (!started) {
        w.setLoggers(process.env.RAILGUN_DEBUG === "all" ? (m: unknown) => console.error("[railgun log]", m) : () => {}, process.env.RAILGUN_DEBUG ? (e: unknown) => console.error("[railgun]", e) : () => {});
        await w.startRailgunEngine("cbooks", memdown(), process.env.RAILGUN_DEBUG === "all", store, false, false, [], [], false);
        started = true;
    }
    const chain = NETWORK_CONFIG[network].chain;
    if (pool) feed(pool, chain);
    // Railgun's config for its local dev network (Hardhat) declares V3 contracts; their deploy:test task deploys V2 only.
    // Where the V3 vault has no code, V3 is switched off for that dev network (the reader reads V2 notes).
    if (network === NetworkName.Hardhat) {
        const code = await new JsonRpcProvider(rpcs[0], chain.id, { staticNetwork: true }).getCode(NETWORK_CONFIG[network].tokenVaultV3Contract ?? ZeroAddress);
        if (code === "0x") (NETWORK_CONFIG[network] as { supportsV3: boolean }).supportsV3 = false;
    }
    await w.loadProvider({ chainId: chain.id, providers: rpcs.map((provider, i) => ({ provider, priority: i + 1, weight: i ? 1 : 2 })) }, network, 15_000);
    return chain;
}

// what of the engine's own is used here and its types keep to itself
type Chain = { type: number; id: number };
interface Contract {
    contract: { interface: { parseLog(l: { topics: string[]; data: string }): { args: never } | null } };
    scanAllEvents(from: number, to: number): Promise<unknown[]>;
    getHistoricalEvents(from: number, to: number, next: () => Promise<number>, commitments: Listener, nullifiers: Listener, unshields: Listener, synced: (n: number) => Promise<void>): Promise<void>;
}
type Listener = (version: string, events: never[]) => Promise<void>;
interface Commitments { treeNumber: number; startPosition: number }
interface Engine {
    quickSyncEvents(version: string, chain: Chain, from: number): Promise<{ commitmentEvents: Commitments[]; nullifierEvents: unknown[]; unshieldEvents: unknown[] }>;
    scanTXIDHistoryV2(chain: Chain): Promise<void>;
    setLastSyncedBlock(version: string, chain: Chain, block: number): Promise<void>;
}
const require = createRequire(import.meta.url), inner = (f: string) => require(path.join(path.dirname(require.resolve("@railgun-community/engine")), f));
const { ContractStore } = inner("contracts/contract-store.js") as { ContractStore: { railgunSmartWalletContracts: { get(_: null, chain: Chain): Contract } } };
const { recursivelyDecodeResult } = inner("utils/ethers.js") as { recursivelyDecodeResult(args: never): unknown };
const { RailgunEngine } = inner("railgun-engine.js") as { RailgunEngine: { validateMerkleroot(version: string, chain: Chain, tree: number, index: number, root: string): Promise<boolean> } };
/** Whether the contract knows this root for one of its trees. */
export const isRoot = (chain: Chain, tree: number, index: number, root: string): Promise<boolean> => RailgunEngine.validateMerkleroot(TXV, chain, tree, index, root);

function feed(pool: Pool, chain: Chain): void {
    const engine = w.getEngine() as unknown as Engine;
    engine.scanTXIDHistoryV2 = async () => {};
    engine.quickSyncEvents = async (version, _, from) => {
        const events = version === TXV ? await eventsIn(ContractStore.railgunSmartWalletContracts.get(null, chain), pool.logs.filter(l => l.blockNumber >= from)) : { commitmentEvents: [], nullifierEvents: [], unshieldEvents: [] };
        // the engine scans on from here, through its own provider: the few blocks made since the logs were read
        if (version === TXV) await engine.setLastSyncedBlock(version, chain, pool.last);
        return events;
    };
}

/** The pool's logs as the engine's events, by the engine's own reader of a range of blocks, which is handed the logs where it
    would ask for them. It goes through a range five hundred blocks at a time: it is given only the stretches that have any. */
async function eventsIn(contract: Contract, logs: PublicLog[]) {
    const commitmentEvents: Commitments[] = [], nullifierEvents: unknown[] = [], unshieldEvents: unknown[] = [];
    const into = (all: unknown[]): Listener => async (_, events) => { for (const e of events) all.push(e); };
    const firstFrom = (block: number) => { let lo = 0, hi = logs.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (logs[mid].blockNumber < block) lo = mid + 1; else hi = mid; } return lo; };
    const reader = Object.create(contract, { scanAllEvents: { value: async (from: number, to: number) => logs.slice(firstFrom(from), firstFrom(to + 1)).map(l => {
        const parsed = contract.contract.interface.parseLog({ topics: [...l.topics], data: l.data });       // null: a kind the engine decodes for itself, or has no use for
        return { ...l, args: parsed ? recursivelyDecodeResult(parsed.args) : undefined };
    }) } }) as Contract;
    for (let i = 0, start = 0; i < logs.length; i++) {
        if (i + 1 < logs.length && logs[i + 1].blockNumber - logs[i].blockNumber < 500) continue;
        await reader.getHistoricalEvents(logs[start].blockNumber, logs[i].blockNumber + 1, async () => 0, into(commitmentEvents), into(nullifierEvents), into(unshieldEvents), async () => {});
        start = i + 1;
    }
    commitmentEvents.sort((a, b) => a.treeNumber - b.treeNumber || a.startPosition - b.startPosition);
    return { commitmentEvents, nullifierEvents, unshieldEvents };
}

export const stopEngine = () => w.stopRailgunEngine();
