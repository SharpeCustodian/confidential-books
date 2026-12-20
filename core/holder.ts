/* THE HOLDER (spec/access.md): whoever keeps the grants and what opens them (the owner, or a service the owner chose), and
   lets others see some of what they read. Others get views (core/view.ts), never a key.

   A holder is a folder:
     log.jsonl   everything that was held, given, withdrawn, viewed and refused, in order, each line naming the hash of the one
                 before it. It is the only record: who may see what now is worked out from it
     sealed/     for each grant, its material, its endpoints (an address may carry a key) and its settings, encrypted
   The keys that open `sealed` and sign views are kept elsewhere (fileKeys: a folder of their own; a hosted service: its key
   service), so that a copy of the holder's folder alone opens nothing. */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { floorOf, type Line, type Shows } from "./adapter.js";
import { DoorError, host, prepare, review, run, valid, wholeSecond, writeRead, type Installed, type RunOptions } from "./door.js";
import { alive, whileHeld } from "./lock.js";
import { putOnce, putWhole } from "./whole.js";
import { sameId, type Grant } from "./spec.js";
import { summaryOf, type Summary } from "./summary.js";
import { cutTo, seal, sealedFor, type Scope, type View, type ProofFile } from "./view.js";

/** A refusal of the holder's own: what was asked cannot be held, given, or shown. */
export class HolderError extends Error {}

// ---- the keys ---------------------------------------------------------------------------------------------------------

export interface Keys {
    /** Encrypt and decrypt, each bound to a label: what was sealed under one does not open under another. */
    seal(label: string, text: string): string;
    open(label: string, sealed: string): string;
    /** The folder of the keys that sign views (seal/). */
    signing: string;
}
/** Keys in a folder of their own: holder.key, 32 random bytes in hex, and those that sign, in sign/. */
export function fileKeys(dir: string): Keys {
    const file = join(dir, "holder.key");
    const key = () => {
        if (!existsSync(file)) throw new HolderError(`no holder.key in ${dir}: without it nothing held here opens`);
        const hex = readFileSync(file, "utf8").trim();
        if (!/^[0-9a-f]{64}$/.test(hex)) throw new HolderError(`${file} is not 32 bytes in hex`);
        return Buffer.from(hkdfSync("sha256", Buffer.from(hex, "hex"), Buffer.alloc(0), "confidential-books/holder/1", 32));
    };
    return {
        signing: join(dir, "sign"),
        seal(label, text) {
            const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key(), iv).setAAD(Buffer.from(label));
            const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
            return `1.${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64")}`;
        },
        open(label, sealed) {
            const b = Buffer.from(sealed.replace(/^1\./, ""), "base64"), d = createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(label)).setAuthTag(b.subarray(12, 28));
            try { return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); }
            catch { throw new HolderError("what is sealed here does not open with these keys: they are another holder's, or it was changed"); }
        },
    };
}
/** Make the keys of a new holder; an existing key is never replaced. */
export function newKeys(dir: string): Keys {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    putOnce(join(dir, "holder.key"), randomBytes(32).toString("hex") + "\n", 0o600);
    return fileKeys(dir);
}

// ---- the log ----------------------------------------------------------------------------------------------------------

/** Someone's permission to see what a grant reads, or part of it (spec/access.md). */
export interface Access extends Omit<Scope, "until"> { version: "read-access/0"; id: string; grant: string; to: string; until?: string; shows?: Shows; expires: string; given_at: string }
export type Entry = { n: number; at: string; before: string } & (
    | { did: "held"; grant: Grant; endpoints: string[] } | { did: "dropped"; grant: string; why?: string }
    | { did: "given"; access: Access } | { did: "withdrawn"; access: string; why?: string }
    | { did: "viewed"; access: string; view: string; from: string; until: string; assets?: string[]; account?: string } & ({ movements: number; ledger: string } | { summary: string })
    | { did: "refused"; access: string; why: string });
type Did = Entry extends infer E ? E extends Entry ? Omit<E, "n" | "at" | "before"> : never : never;
/** `signer` is the SHA-256 of the key its views are sealed with: what whoever receives one may ask for, once, and compare. */
export interface Head { version: "access-log/0"; holder: string; name: string; signer: string; at: string }

const sha = (text: string | Buffer) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const iso = (t: Date) => t.toISOString().replace(/\.\d{3}Z$/, "Z");

/** A holder's log, every line checked against the one before it. `cut` is how many bytes of a last line that was never
    finished follow it: nothing was told that it had happened, so it did not. */
export function readLog(dir: string): { head: Head; entries: Entry[]; last: string; end: number; cut: number } {
    const file = join(dir, "log.jsonl");
    if (!existsSync(file)) throw new HolderError(`${dir} is not a holder's folder: it has no log.jsonl`);
    const bytes = readFileSync(file), end = bytes.lastIndexOf(10) + 1, lines = bytes.toString("utf8", 0, end).split("\n").slice(0, -1);
    const parse = (line: string, n: number) => { try { return JSON.parse(line); } catch { throw new HolderError(`the log is broken at line ${n + 1}: it is not JSON`); } };
    const head = parse(lines[0] ?? "", 0) as Head, entries: Entry[] = [];
    if (head.version !== "access-log/0") throw new HolderError("the log does not begin as one");
    let last = sha(lines[0]);
    for (const [i, line] of lines.slice(1).entries()) {
        const e = parse(line, i + 1) as Entry;
        if (e.before !== last || e.n !== i + 1) throw new HolderError(`the log is broken at entry ${i + 1}: it does not follow the one before it, so something was changed or taken out`);
        entries.push(e); last = sha(line);
    }
    return { head, entries, last, end, cut: bytes.length - end };
}

/** Why a log does not hold a view that says it does; nothing where it does. A view carries the hash of its own entry, so that
    neither can be changed, and the log not cut short before it, without the other showing it. */
export function notInLog(dir: string, view: View): string {
    const { head, entries } = readLog(dir), e = view.log && entries[view.log.entry - 1];
    if (!view.log) return "the view names no log";
    if (view.log.holder !== head.holder) return "the view is another holder's";
    if (!e) return `the log ends before entry ${view.log.entry}, which the view says is its own`;
    const line = readFileSync(join(dir, "log.jsonl"), "utf8").split("\n")[e.n];
    return e.did === "viewed" && e.view === view.id && sha(line) === view.log.sha256 ? "" : `entry ${e.n} is not the one the view was made with`;
}

export interface Held { grant: Grant; endpoints: string[]; since: string; dropped?: string }
export interface Given { access: Access; ended?: string; views: number }
/** Who holds and may see what, after everything in the log. `ended` says why an access no longer is one, but for its time. */
function standing(entries: Entry[]): { grants: Map<string, Held>; given: Map<string, Given> } {
    const grants = new Map<string, Held>(), given = new Map<string, Given>();
    for (const e of entries) {
        if (e.did === "held") grants.set(e.grant.id, { grant: e.grant, endpoints: e.endpoints, since: e.at });
        else if (e.did === "given") given.set(e.access.id, { access: e.access, views: 0 });
        else if (e.did === "withdrawn") given.get(e.access)!.ended ??= `it was withdrawn on ${e.at}${e.why ? ` (${e.why})` : ""}`;
        else if (e.did === "viewed") given.get(e.access)!.views++;
        else if (e.did === "dropped") {
            grants.get(e.grant)!.dropped = e.at;
            for (const g of given.values()) if (g.access.grant === e.grant) g.ended ??= `its grant was dropped on ${e.at}`;
        }
    }
    return { grants, given };
}
/** Why an access shows nothing now; undefined where it does. */
export const endedBecause = (g: Given, now: Date): string | undefined => g.ended ?? (Date.parse(g.access.expires) <= now.getTime() ? `it ended on ${g.access.expires}` : undefined);

// ---- the holder -------------------------------------------------------------------------------------------------------

export interface HolderOptions { now?: () => Date }
export interface Source { material: string | null; endpoints: string[]; settings?: Record<string, unknown> }
export interface AskForView { access: string; from?: string; until?: string; account?: string; assets?: string[] }
/** `proven`: it carries a proof, so whoever receives it can check it against the network. `lines`, where it shows less than every movement. */
export interface MadeView { view: View; movements: number; lines?: Line[]; problems: string[]; notes: string[]; proven: boolean }

export class Holder {
    private constructor(readonly dir: string, readonly head: Head, private readonly now: () => Date) {}
    get id(): string { return this.head.holder; }
    get name(): string { return this.head.name; }

    /** Begin a holder in an empty folder, with the keys it will sign with. */
    static async create(dir: string, name: string, keys: Keys, o: HolderOptions = {}): Promise<Holder> {
        // what an earlier beginning left, that was stopped before its log was there, is nothing yet
        if (existsSync(dir) && readdirSync(dir).some(f => f !== "sealed" && !f.endsWith(".part"))) throw new HolderError(`${dir} is not empty`);
        if (!/^[^\x00-\x1f]{1,200}$/.test(name)) throw new HolderError("a holder has a name of one line");
        const signer = `sha256:${(await seal(["--ready", "--keys", keys.signing])).trim()}`;
        mkdirSync(join(dir, "sealed"), { recursive: true, mode: 0o700 });
        const now = o.now ?? (() => new Date()), head: Head = { version: "access-log/0", holder: `urn:uuid:${randomUUID()}`, name, signer, at: iso(now()) };
        if (!putOnce(join(dir, "log.jsonl"), JSON.stringify(head) + "\n", 0o600)) throw new HolderError(`${dir} is another holder's, begun at the same moment`);
        return new Holder(resolve(dir), head, now);
    }
    static open(dir: string, o: HolderOptions = {}): Holder {
        return new Holder(resolve(dir), readLog(dir).head, o.now ?? (() => new Date()));
    }

    entries(): Entry[] { return readLog(this.dir).entries; }
    standing() { return standing(this.entries()); }

    /** Keep a grant and what opens it. The request is checked as a read's is, so that what could never be read is not held. */
    async hold(grant: Grant, source: Source, keys: Keys, adapters: Installed[]): Promise<void> {
        if (!source.endpoints.length) throw new HolderError("a grant is held with the endpoints it is read from");
        prepare({ action: "read", grant, material: source.material, endpoints: source.endpoints, settings: source.settings, state: this.state, now: this.now() }, adapters);
        const sealed = keys.seal(this.label(grant.id), JSON.stringify({ material: source.material && readFileSync(source.material).toString("base64"), endpoints: source.endpoints, settings: source.settings ?? {} }));
        await this.append(({ grants }) => {
            if (grants.get(grant.id) && !grants.get(grant.id)!.dropped) throw new HolderError(`the grant ${grant.id} is held already`);
            putWhole(this.box(grant.id), sealed + "\n", 0o600);
            return { did: "held", grant, endpoints: source.endpoints.map(host) };
        });
    }
    /** Stop holding a grant: what opens it is deleted here, and every access given under it ends. */
    async drop(id: string, why?: string): Promise<void> {
        await this.append(({ grants }) => {
            const g = grants.get(id) ?? none("grant", id);
            if (g.dropped) throw new HolderError(`the grant ${id} was dropped on ${g.dropped}`);
            rmSync(this.box(id), { force: true });
            return { did: "dropped", grant: id, ...(why ? { why } : {}) };
        });
    }

    /** Let someone see what a grant reads, or part of it, until a day. Never more than the grant, and never without an end. `shows`:
        less than every movement of it (spec/summary.md). */
    async give(o: { grant: string; to: string; expires: string; from?: string; until?: string; account?: string; assets?: string[]; shows?: Shows }): Promise<Access> {
        let access!: Access;
        await this.append(({ grants }) => {
            const held = grants.get(o.grant) ?? none("grant", o.grant), g = held.grant;
            if (held.dropped) throw new HolderError(`the grant ${g.id} was dropped on ${held.dropped}`);
            const end = o.until ?? g.until, until = end && wholeSecond(end, Math.floor), account = g.account ?? o.account, assets = o.assets ?? g.assets;
            access = valid<Access>("access", { version: "read-access/0", id: `urn:uuid:${randomUUID()}`, grant: g.id, to: o.to, ...(account ? { account } : {}), ...(assets ? { assets } : {}),
                from: wholeSecond(o.from ?? g.from, Math.ceil), ...(until ? { until } : {}), ...(o.shows ? { shows: o.shows } : {}), expires: o.expires, given_at: iso(this.now()) }, "the access");
            const wider = widerThan(access, g);
            if (wider) throw new HolderError(`an access is never wider than its grant: ${wider}`);
            if (o.account && !sameId(o.account, account)) throw new HolderError(`the grant reads ${account} only`);
            if (until && !(Date.parse(access.from) < Date.parse(until))) throw new HolderError(`nothing lies between ${access.from} and ${until}`);
            if (o.shows && floorOf(o.shows) !== undefined && !(account && assets?.length === 1)) throw new HolderError("that at least so much is held is said of one account in one asset: name them");
            if (!(Date.parse(o.expires) > this.now().getTime())) throw new HolderError(`it would have ended already, on ${o.expires}`);
            return { did: "given", access };
        });
        return access;
    }
    /** End an access now. What was already given cannot be taken back (spec/view.md, rule 4). */
    async withdraw(id: string, why?: string): Promise<void> {
        await this.append(({ given }) => {
            const g = given.get(id) ?? none("access", id);
            if (g.ended) throw new HolderError(`the access ${id} is over already: ${g.ended}`);
            return { did: "withdrawn", access: id, ...(why ? { why } : {}) };
        });
    }

    /** Make a view for someone with access, in a new folder: read afresh, cut to what they may see, sealed. Refusals are logged
        with their reason, and so is every view, before it is handed over. */
    async view(ask: AskForView, keys: Keys, adapters: Installed[], out: string, o: RunOptions & { state?: string; references?: string[]; prove?: boolean } = {}): Promise<MadeView> {
        const { given, grants } = this.standing(), g = given.get(ask.access) ?? none("access", ask.access);
        if (existsSync(out) && readdirSync(out).length) throw new HolderError(`${out} is not empty`);
        // it is made beside its place; what another left there when it was killed is taken away, as there are payments in it
        const half = `${resolve(out)}.part-`, part = `${half}${process.pid}-${randomUUID().slice(0, 8)}`, beside = dirname(half);
        for (const f of existsSync(beside) ? readdirSync(beside).map(f => join(beside, f)) : []) if (f.startsWith(half) && !alive(Number(f.slice(half.length).split("-")[0]), false)) rmSync(f, { recursive: true, force: true });
        try {
            const scope = this.scopeOf(g, ask), grant = grants.get(g.access.grant)!.grant, { shows } = g.access;
            // before a read that may be long, not after it
            if (`sha256:${(await seal(["--ready", "--keys", keys.signing])).trim()}` !== this.head.signer) throw new HolderError("these are not the keys this holder signs with");
            const { request, adapter, wider, secret } = this.requestFor(grant, scope, keys, adapters, { ...o, prove: o.prove === false ? undefined : shows ?? "movements" });
            const ran = await run(adapter, request, { ...o, secret }).catch(e => { throw o.signal?.aborted ? new HolderError("it was stopped before the view was made") : e; });
            const whole = review(ran, request, adapter, this.now(), secret), read = cutTo(whole, scope, wider), { proof } = whole;

            const lines = shows && summaryOf(read, shows), { name, release } = adapter.manifest;
            mkdirSync(part, { recursive: true, mode: 0o700 });
            if (lines) writeFileSync(join(part, "summary.json"), JSON.stringify(valid<Summary>("summary", { version: "read-summary/0", grant: grant.id, shows, adapter: { name, release }, covered: { from: read.covered.from, until: read.covered.until },
                endpoints: request.endpoints.map(host), read_at: iso(this.now()), lines }, "the summary"), null, 2) + "\n");
            else writeRead(part, request, adapter, read, this.now());
            if (proof) writeFileSync(join(part, "proof.json"), JSON.stringify({ version: "read-proof/0", method: grant.method, shows: request.prove!, proof } satisfies ProofFile, null, 2) + "\n");
            const id = `urn:uuid:${randomUUID()}`, movements = read.movements.filter(m => m.movement !== "opening").length;
            const entry = await this.append(({ given }) => {
                const why = endedBecause(given.get(ask.access)!, this.now());       // it may have been withdrawn while this was read
                if (why) throw new DoorError("access-refused", `this access shows nothing: ${why}`);
                return { did: "viewed", access: ask.access, view: id, ...scope, ...(lines ? { summary: sha(readFileSync(join(part, "summary.json"))) } : { movements, ledger: sha(readFileSync(join(part, "ledger.csv"))) }) };
            });
            const view = valid<View>("view", { version: "read-view/0", id, grant: grant.id, access: ask.access, ...scope, ...(shows ? { shows } : {}), for: g.access.to, holder: this.name, issued_at: iso(this.now()),
                reissue_until: g.access.expires, log: { holder: this.id, entry: entry.n, sha256: entry.sha256 } }, "the view");
            writeFileSync(join(part, "view.json"), JSON.stringify(view, null, 2) + "\n");
            await seal([part, "--account", sealedFor(scope), "--from", scope.from, "--to", scope.until, "--keys", keys.signing]);
            if (existsSync(out)) rmdirSync(out);                           // it was empty when this began: what was put there since stays, and stops this
            renameSync(part, out);
            return { view, movements, ...(lines ? { lines } : {}), problems: read.problems, notes: read.notes, proven: !!proof };
        } catch (e) {
            const why = e instanceof DoorError ? `${e.code}: ${e.message}` : (e as Error).message;
            await this.append(() => ({ did: "refused", access: ask.access, why }));
            throw e;
        } finally { if (existsSync(part)) rmSync(part, { recursive: true, force: true }); }
    }

    /** What is asked, where the access allows it: all of what it shows where nothing narrower is asked. Wider is refused, not cut. */
    private scopeOf(g: Given, ask: AskForView): Scope {
        const a = g.access, why = endedBecause(g, this.now());
        if (why) throw new DoorError("access-refused", `this access shows nothing: ${why}`);
        const now = iso(this.now()), scope: Scope = { from: wholeSecond(ask.from ?? a.from, Math.ceil), until: wholeSecond(ask.until ?? (a.until && Date.parse(a.until) < Date.parse(now) ? a.until : now), Math.floor) };
        const account = ask.account ?? a.account, assets = ask.assets ?? a.assets;
        Object.assign(scope, account ? { account } : {}, assets ? { assets } : {});
        const wider = widerThan(scope, a);
        if (wider) throw new DoorError("access-refused", `this access does not show that: ${wider}`);
        if (!(Date.parse(scope.from) < Date.parse(scope.until))) throw new DoorError("access-refused", `nothing lies between ${scope.from} and ${scope.until}`);
        return scope;
    }
    /** The read a view is cut from. The grant is narrowed to the scope, so that nothing more is read; one its account signed
        (a statement) holds only as it was signed, and is read whole and cut after. */
    private requestFor(grant: Grant, scope: Scope, keys: Keys, adapters: Installed[], o: { state?: string; references?: string[]; prove?: "movements" | Shows }) {
        if (!existsSync(this.box(grant.id))) throw new HolderError(`what opens the grant ${grant.id} is not here`);
        const source = JSON.parse(keys.open(this.label(grant.id), readFileSync(this.box(grant.id), "utf8").trim())) as { material: string | null; endpoints: string[]; settings: Record<string, unknown> };
        // what opens the grant is in memory from here to the adapter, and never in a file (door.ts, run)
        const material = source.material === null ? null : Buffer.from(source.material, "base64");
        const { account, assets, from, until } = scope, narrowed: Grant = grant.statement ? grant : { ...grant, ...(account ? { account } : {}), ...(assets ? { assets } : {}) };
        const wider = !!widerThan({ ...narrowed, from, until }, scope);
        // a proof shows all that was read: one of a read wider than the view would show more than the view
        return { wider, ...prepare({ action: "read", grant: narrowed, material, period: { from, until }, endpoints: source.endpoints, settings: source.settings, state: o.state ?? this.state, references: o.references, prove: wider ? undefined : o.prove, now: this.now() }, adapters) };
    }

    /** The public history that replaying reads keep (spec/history.md): nothing of anyone's. */
    private get state(): string { return join(this.dir, "state"); }
    private label(grant: string): string { return `${this.id} ${grant}`; }
    private box(grant: string): string { return join(this.dir, "sealed", `${createHash("sha256").update(grant).digest("hex").slice(0, 40)}.box`); }

    /** Add what `f` decides to the log, with the log as it then is: nothing else is written to it meanwhile. On disk before this
        returns. */
    private append(f: (now: ReturnType<typeof standing>) => Did): Promise<{ n: number; sha256: string }> {
        return whileHeld(join(this.dir, "log.lock"), () => {
            const { entries, last, end, cut } = readLog(this.dir), n = entries.length + 1;
            const line = JSON.stringify({ n, at: iso(this.now()), ...f(standing(entries)), before: last }), bytes = Buffer.from(line + "\n"), fd = openSync(join(this.dir, "log.jsonl"), "r+");
            try {
                if (cut) ftruncateSync(fd, end);
                for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at, end + at);
                fsyncSync(fd);
            } finally { closeSync(fd); }
            return { n, sha256: sha(line) };
        });
    }
}
const none = (what: string, id: string): never => { throw new HolderError(`no ${what} ${id} here`); };

/** Whether the keys' folder is the holder's, or in it: a copy of the holder's would then carry what opens it. */
export const keysInside = (dir: string, keys: string): boolean => !/^\.\.([/\\]|$)/.test(relative(resolve(dir), resolve(keys)));

/** How one scope reaches outside another, in words; nothing where it does not. */
function widerThan(a: { account?: string; assets?: string[]; from: string; until?: string }, than: { account?: string; assets?: string[]; from: string; until?: string }): string {
    if (than.account && !sameId(a.account, than.account)) return `it reads ${than.account} only${a.account ? `, not ${a.account}` : ""}`;
    const extra = than.assets && (a.assets ? a.assets.find(x => !than.assets!.some(y => sameId(x, y))) : "every asset");
    if (extra) return `it reads ${than.assets!.join(", ")} only, not ${extra}`;
    if (Date.parse(a.from) < Date.parse(than.from)) return `it begins on ${than.from}`;
    if (than.until && !(a.until && Date.parse(a.until) <= Date.parse(than.until))) return `it ends on ${than.until}`;
    return "";
}
