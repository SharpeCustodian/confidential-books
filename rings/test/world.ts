/* A stub world for the reader (src/adapter.ts) and the unmodified SDK, made by the audit's second reviewer and kept as the reader's
   offline test (test/offline.ts): a local HTTP server that answers as Helius's indexer does (its wire format taken from devnet) and
   as a Solana RPC does. Every private transaction in it is built and sealed by the SDK's own ConfidentialTransfer and
   encodeProofless, as test/scenario.ts builds the real ones; only the proof is missing, which neither the SDK's sync nor the reader
   looks at. Solana's side of a transaction is given as what each account's SOL changed by, and as the System program's transfers
   (`transfers`, or else the changes paired off); "tree" stands for the tree's own address. The registry has no record (no key was
   replaced). */
import http from "node:http";
import { createPrivateKey, sign as edSign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { initializePoseidon, LocalShieldedKeys, ShieldedKeypair, SigningKey, Wallet } from "@heliuslabs/spr";
import { ed25519DerivationMessage } from "@heliuslabs/spr/keypair";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo, Utxo, WithdrawalTarget } from "@heliuslabs/spr/transaction";
import { decryptTransactions } from "../node_modules/@heliuslabs/spr/dist/transaction/wallet/sync.js";
import * as codecs from "../node_modules/@heliuslabs/spr/dist/transaction/serialization/codecs.js";

await initializePoseidon();
export const NET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const SOL = "11111111111111111111111111111111" as never, TREE = "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export const b58 = (bytes: Uint8Array): string => { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of bytes) { if (b !== 0) break; s = "1" + s; } return s; };
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const blinding = () => { const b = crypto.getRandomValues(new Uint8Array(32)); b[0] = 0; return b as never; };
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

export interface Party { name: string; seed: Uint8Array; kp: ShieldedKeypair; address: string }
export function party(name: string): Party {
    const seed = crypto.getRandomValues(new Uint8Array(32)), kp = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(seed as never));
    return { name, seed, kp, address: String(kp.toSolanaSigner().address) };
}
/** The party's derivation seed, as its wallet makes it (the reader's material). */
export function derivationSeed(p: Party): string {
    const pub = p.kp.shieldedAddress().confidentialViewTag() as unknown as Uint8Array;
    return edSign(null, ed25519DerivationMessage(pub as never), createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(p.seed)]), format: "der", type: "pkcs8" })).toString("hex");
}

interface Event { slot: number; txSignature: string; eventIndex: number; txViewingPk?: string; salt?: string; outputSlots: { viewTag: string; outputContext: { hash: string; tree: string; treeId: number; leafIndex: number }; payload: string }[]; messages: never[]; nullifiers: string[]; proofless: boolean; ringProgramId?: string }
export interface ChainTx { slot: number; blockTime: number | null; meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances: never[]; postTokenBalances: never[] }; transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } } }
/** How Solana shows a transaction: its signers (the fee payer first) and what each account's SOL changed by, the fee apart. */
export interface Public { signers: string[]; change?: Record<string, number>; transfers?: [string, string, number][]; noBlockTime?: true; blockTime?: number | null; slot?: number; chainSlot?: number; err?: unknown; missing?: true }

export class World {
    events: Event[] = []; chain = new Map<string, ChainTx | null>(); leaf = 5000; slot = 1000; time = Date.parse("2026-12-10T00:00:00Z") / 1000;
    registry = new AssetRegistry();
    private sig() { return b58(crypto.getRandomValues(new Uint8Array(64))); }
    /** Times of the slots whose transactions Solana gives no time for, as their blocks have it (getBlockTime): none where `noBlockTime`. */
    blockTimes = new Map<number, number | null>();
    private land(pub: Public): { slot: number; sig: string } {
        const slot = pub.slot ?? (this.slot += 10), sig = this.sig(); this.time += 60;
        const named = (k: string) => (k === "tree" ? TREE : k), change = Object.fromEntries(Object.entries(pub.change ?? {}).map(([k, v]) => [named(k), v]));
        const keys = [...new Set([...pub.signers, ...Object.keys(change)])], pre = keys.map(() => 10_000_000_000);
        // the System program's transfers: as given, or the changes paired off (what each account lost, to those that gained)
        let transfers = (pub.transfers ?? []).map(([a, b, n]) => [named(a), named(b), n] as [string, string, number]);
        if (!pub.transfers) {
            const out = Object.entries(change).filter(([, v]) => v < 0).map(([k, v]) => [k, -v] as [string, number]), into = Object.entries(change).filter(([, v]) => v > 0).map(([k, v]) => [k, v] as [string, number]);
            for (const g of into) for (const l of out) { const n = Math.min(g[1], l[1]); if (n > 0) { transfers.push([l[0], g[0], n]); g[1] -= n; l[1] -= n; } }
        }
        const instructions = transfers.map(([source, destination, lamports]) => ({ program: "system", parsed: { type: "transfer", info: { source, destination, lamports } } }));
        if (pub.blockTime === null) this.blockTimes.set(pub.chainSlot ?? slot, pub.noBlockTime ? null : this.time);
        if (!pub.missing) this.chain.set(sig, { slot: pub.chainSlot ?? slot, blockTime: pub.blockTime === undefined ? this.time : pub.blockTime, transaction: { message: { accountKeys: keys.map(k => ({ pubkey: k, signer: pub.signers.includes(k) })), instructions: [] } },
            meta: { err: pub.err ?? null, fee: 5000, preBalances: pre, postBalances: keys.map((k, i) => pre[i] + (change[k] ?? 0) - (i === 0 ? 5000 : 0)), preTokenBalances: [], postTokenBalances: [], innerInstructions: [{ index: 0, instructions }] } } as never);
        else this.chain.set(sig, null);
        return { slot, sig };
    }
    /** The time Solana gives the transaction made last. */
    get now() { return this.time; }
    /** A deposit without a proof: `to` gives the indexing tag, `owner` whose money the output is (they need not be the same party). */
    deposit(to: Party, amount: bigint, pub: Public, o: { owner?: Party; ring?: string } = {}): string { return this.depositBatch([{ to, amount, ...o }], pub); }
    /** One deposit instruction with several entries (the protocol's `deposit` is a batch): one event, one output slot an entry. */
    depositBatch(entries: { to: Party; amount: bigint; owner?: Party; ring?: string }[], pub: Public): string {
        const { slot, sig } = this.land(pub);
        const outputSlots = entries.map(x => {
            const owner = x.owner ?? x.to, leafIndex = this.leaf++;
            const value = { owner: owner.kp.shieldedAddress().ownerHash(), blinding: blinding(), asset: SOL, amount: x.amount, ...(x.ring ? { ringProgramId: x.ring } : {}) };
            const utxo = codecs.prooflessUtxo(value as never, owner.kp.shieldedAddress().signingPublicKey);
            const hash = utxo.hash(owner.kp.shieldedAddress().nullifierPublicKey, 0 as never);
            const payload = (codecs as any).encodeOutputData(codecs.EncryptedScheme.proofless, codecs.encodeProofless(value as never));
            return { viewTag: x.to.address, outputContext: { hash: b58(hash), tree: TREE, treeId: 0, leafIndex }, payload: b64(payload) };
        });
        const ring = entries.find(x => x.ring)?.ring;
        this.events.push({ slot, txSignature: sig, eventIndex: 0, proofless: true, messages: [], nullifiers: [], ...(ring ? { ringProgramId: ring } : {}), outputSlots });
        return sig;
    }
    /** What the SDK's own sync makes of the world for a party. */
    async wallet(p: Party) {
        const wallet = new Wallet({ identity: p.kp.shieldedAddress(), registry: new AssetRegistry() });
        const txs = this.events.map(e => this.decoded(e));
        await decryptTransactions({ wallet, keys: LocalShieldedKeys.fromKeypair(p.kp), transactions: [...txs.filter(t => !t.proofless), ...txs.filter(t => t.proofless)] } as never);
        return wallet;
    }
    private raw = new Map<string, any>();
    private decoded(e: Event) { return this.raw.get(e.txSignature + e.eventIndex); }
    /** A transfer built and sealed by the SDK from the party's unspent outputs (or, for a stranger, from money it is taken to hold). */
    async transfer(from: Party, sends: [Party, bigint][], pub: Public, o: { withdraw?: [bigint, string]; holds?: bigint } = {}): Promise<string> {
        const mine = o.holds !== undefined ? [] : (await this.wallet(from)).utxos().filter(u => !u.spent && !u.utxo.ringProgramId);
        const inputs = o.holds !== undefined
            ? [ProofInputUtxo.fromKeypair(new Utxo({ owner: from.kp.shieldedAddress().signingPublicKey, asset: SOL, amount: o.holds, blinding: blinding() } as never), from.kp)]
            : mine.map(u => ProofInputUtxo.fromKeypair(u.utxo, from.kp));
        const t = new ConfidentialTransfer(from.kp.shieldedAddress(), inputs, pub.signers[0] as never);
        for (const [to, amount] of sends) t.send((to as any).shielded ?? to.kp.shieldedAddress(), SOL, amount);
        if (o.withdraw) t.withdraw(SOL, o.withdraw[0], WithdrawalTarget.sol({ recipient: o.withdraw[1] as never }));
        const p: any = t.sign(from.kp, this.registry), e = p.externalData, { slot, sig } = this.land(pub);
        const nullifiers: Uint8Array[] = o.holds !== undefined ? [p.firstNullifier()] : mine.map(u => u.nullifier as unknown as Uint8Array);
        const first = this.leaf; this.leaf += e.outputs.length;
        this.events.push({ slot, txSignature: sig, eventIndex: 0, proofless: false, messages: [], txViewingPk: b64(e.txViewingPublicKey.toBytes()), salt: b64(e.salt), nullifiers: nullifiers.map(b58),
            outputSlots: e.outputs.map((x: any, i: number) => ({ viewTag: b58(e.resolvedOwnerTags[i]), outputContext: { hash: b58(x.utxoHash), tree: TREE, treeId: 0, leafIndex: first + i }, payload: b64(x.data) })) });
        return sig;
    }
    /** Keep the SDK's own decoded form of each event beside its wire form (for wallet()). */
    private index() {
        const unb58 = (s: string) => { let n = 0n; for (const c of s) n = n * 58n + BigInt(B58.indexOf(c)); const out: number[] = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; } for (const c of s) { if (c !== "1") break; out.unshift(0); } while (out.length < 32) out.unshift(0); return Uint8Array.from(out); };
        for (const e of this.events) if (!this.raw.has(e.txSignature + e.eventIndex)) this.raw.set(e.txSignature + e.eventIndex, { slot: BigInt(e.slot), txSignature: e.txSignature, eventIndex: e.eventIndex, proofless: e.proofless, messages: [],
            ...(e.txViewingPk ? { txViewingPublicKey: (this as any).X.fromBytes(Uint8Array.from(Buffer.from(e.txViewingPk, "base64"))), salt: Uint8Array.from(Buffer.from(e.salt!, "base64")) } : {}), ...(e.ringProgramId ? { ringProgramId: e.ringProgramId } : {}),
            nullifiers: e.nullifiers.map(unb58), outputSlots: e.outputSlots.map(o => ({ viewTag: unb58(o.viewTag), payload: Uint8Array.from(Buffer.from(o.payload, "base64")), outputContext: { hash: unb58(o.outputContext.hash), tree: o.outputContext.tree, leafIndex: BigInt(o.outputContext.leafIndex) } })) });
    }
    async ready() { (this as any).X = (await import("../node_modules/@heliuslabs/spr/dist/keypair/x25519.js")).X25519PublicKey; const w = this.wallet.bind(this); this.wallet = async p => { this.index(); return w(p); }; return this; }

    /** Serve the indexer and Solana on one local port; `lie` may change any answer on its way out. */
    serve(lie?: (method: string, result: any, params: any) => any): Promise<{ url: string; close: () => void; asked: string[] }> {
        const asked: string[] = [], context = () => ({ blockTime: this.time + 1000, slot: this.slot + 1000 });
        const page = (data: unknown[]) => ({ context: context(), outputTreeId: 0, data, paginationToken: null });
        const answer = (method: string, params: any): unknown => {
            if (method === "getGenesisHash") return GENESIS;
            if (method === "getAccountInfo") return { context: { slot: this.slot }, value: null };   // no registry record: no key was replaced
            if (method === "getBlockTime") return this.blockTimes.get(params[0]) ?? null;
            if (method === "getSignaturesForAddress") return [];
            if (method === "getProgramAccounts") return [];
            if (method === "getTransaction") return this.chain.get(params[0]) ?? null;
            if (method === "getTokenSupply") return { context: { slot: 1 }, value: { amount: "0", decimals: 6, uiAmountString: "0" } };
            const by = (hit: (e: Event) => boolean) => page(this.events.filter(hit).map(e => ({ slot: e.slot, signature: e.txSignature, events: [e] })));
            if (method === "getShieldedTransactionsByTags") return by(e => e.outputSlots.some(o => params.tags.includes(o.viewTag)));
            if (method === "getShieldedTransactionsByNullifiers") return by(e => e.nullifiers.some(n => params.nullifiers.includes(n)));
            if (method === "getEncryptedUtxosByTags") return page(this.events.filter(e => e.outputSlots.some(o => params.tags.includes(o.viewTag))).map(e => ({ slot: e.slot, signature: e.txSignature,
                outputs: e.outputSlots.filter(o => params.tags.includes(o.viewTag)).map(o => ({ slot: e.slot, txSignature: e.txSignature, outputSlot: o, ...(e.txViewingPk ? { txViewingPk: e.txViewingPk, salt: e.salt } : {}) })) })));
            if (method === "getShieldedTransactionsBySignature") return { context: context(), outputTreeId: 0, transactions: this.events.filter(e => e.txSignature === params.txSignature).map(e => ({ eventIndex: e.eventIndex, transaction: e })) };
            throw new Error(`the stub does not answer ${method}`);
        };
        return new Promise(resolve => {
            const server = http.createServer(async (req, res) => {
                let body = ""; for await (const c of req) body += c;
                const q = JSON.parse(body); asked.push(q.method);
                let out: unknown;
                try { const result = answer(q.method, q.params); out = { jsonrpc: "2.0", id: q.id, result: lie ? lie(q.method, result, q.params) : result }; }
                catch (e) { out = { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: (e as Error).message } }; }
                res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out));
            }).listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close(), asked }));
        });
    }
}

/** Run the reader (the library's own folder unless ADAPTER names a copy) on the world, for `account`, and give its answer. */
export async function read(world: World, account: Party, o: { from?: string; until?: string; fees?: true; lie?: Parameters<World["serve"]>[0]; material?: string; positions?: { first?: string; last?: string }; asset?: string; endpoints?: (url: string) => string[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "peer-rings-")), material = join(dir, "seed");
    writeFileSync(material, o.material ?? derivationSeed(account), { mode: 0o600 });
    const s = await world.serve(o.lie), id = `${NET}:${account.address}`;
    const request = { version: "read-request/0", action: "read", material, period: { from: o.from ?? "2026-12-01T00:00:00Z", until: o.until ?? "2027-01-01T00:00:00Z" }, endpoints: o.endpoints ? o.endpoints(s.url) : [s.url, s.url], settings: {}, ...(o.fees ? { fees: true } : {}), ...(o.positions ? { positions: o.positions } : {}),
        grant: { version: "read-grant/0", id: "urn:uuid:peer", family: "view", method: "privacy-rings-derivation-seed", account: id, assets: [o.asset ?? `${NET}/slip44:501`], material: { kind: "seed", fingerprint: "sha256:0", held_by: "peer" }, from: "2026-01-01T00:00:00Z", revocable: "none", issued_by: id, issued_at: "2026-12-01T00:00:00Z" } };
    const adapter = process.env.ADAPTER ?? new URL("..", import.meta.url).pathname;
    const { spawn } = await import("node:child_process");
    const r = await new Promise<{ stdout: string; stderr: string }>(done => { const c = spawn("npx", ["--no-install", "tsx", "src/adapter.ts"], { cwd: adapter }); let stdout = "", stderr = "";
        c.stdout.on("data", d => stdout += d); c.stderr.on("data", d => stderr += d); const t = setTimeout(() => { stderr += "\nKILLED after 60 s"; c.kill("SIGKILL"); }, 60_000);
        c.on("close", () => { clearTimeout(t); done({ stdout, stderr }); }); c.stdin.end(JSON.stringify(request)); });
    s.close();
    let answer: any; try { answer = JSON.parse(r.stdout); } catch { answer = { unparsed: r.stdout }; }
    return { answer, stderr: r.stderr, asked: s.asked, request };
}
/** Print a read as its books. */
export function show(title: string, a: any, names: Record<string, string> = {}) {
    const name = (x: string) => names[x] ? `${names[x]}` : x ? x.slice(0, 8) + "…" : '""';
    console.log(`\n== ${title}`);
    if (a.error) { console.log(`   ERROR ${a.error.code}: ${a.error.message}`); return; }
    for (const m of a.movements ?? []) console.log(`   ${m.time_utc} ${m.movement.padEnd(17)} ${m.visibility.padEnd(7)} party=${name(m.party).padEnd(10)} ${m.amount.padStart(14)} after ${m.balance_after.padStart(13)} | ${m.checks}`);
    for (const b of a.balances ?? []) console.log(`   opening ${b.opening}  closing ${b.closing}`);
    for (const f of a.fees ?? []) console.log(`   fee ${f.amount} ${f.time_utc}`);
    console.log(`   problems: ${JSON.stringify(a.problems ?? [])}`);
    for (const n of a.notes ?? []) if (!n.startsWith("which transactions")) console.log(`   note: ${n}`);
}

/** The same read through the library's front door (cbooks conform, one case): what the door itself says of the answer. */
export async function door(world: World, account: Party, expect: object, o: { from?: string; until?: string } = {}): Promise<string> {
    const { createHash } = await import("node:crypto"), { spawn } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "peer-rings-door-")), material = join(dir, "seed"), seed = derivationSeed(account);
    writeFileSync(material, seed, { mode: 0o600 });
    const s = await world.serve(), id = `${NET}:${account.address}`;
    const request = { version: "read-request/0", action: "read", material, period: { from: o.from ?? "2026-12-01T00:00:00Z", until: o.until ?? "2026-12-20T00:00:00Z" }, endpoints: [s.url, s.url], settings: {},
        grant: { version: "read-grant/0", id: "urn:uuid:5b0c1c1e-0000-4000-8000-000000000001", family: "view", method: "privacy-rings-derivation-seed", account: id, assets: [`${NET}/slip44:501`],
            material: { kind: "the account's derivation seed", fingerprint: "sha256:" + createHash("sha256").update(seed).digest("hex"), held_by: "peer" }, from: "2026-01-01T00:00:00Z", revocable: "none", issued_by: id, issued_at: "2026-12-01T00:00:00Z" } };
    const file = join(dir, "case.json");
    writeFileSync(file, JSON.stringify({ version: "conformance-case/0", adapter: "rings", cases: [{ name: "peer", request, expect }] }));
    const out = await new Promise<string>(done => { const c = spawn("npx", ["tsx", "cbooks.ts", "conform", file], { cwd: new URL("../../core", import.meta.url).pathname }); let text = "";
        c.stdout.on("data", d => text += d); c.stderr.on("data", d => text += d); c.on("close", () => done(text)); });
    s.close();
    return out.split("\n").filter(l => /^(PASS|FAIL|NOT READ)/.test(l)).join("\n").slice(0, 700);
}
