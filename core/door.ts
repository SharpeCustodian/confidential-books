/* The front door (spec/adapter.md, "What the front door checks"): finds the adapter for a grant, checks the request,
   runs the adapter, checks its answer, and writes the books and a receipt of the read. Every host that runs readers
   checks every answer this way. */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { COMES_IN, ONE_AND_TOTAL, checkReads, csvCell, decimal, grouped, isProblem, keyOf, ledgerCsv, rawUnits, sameId, scaled, unread, type Grant, type Movement, type Read } from "./spec.js";
import { TOO_LONG, add, called, kindOf, withoutPaths, type ConfirmRequest, type Covered, type ErrorCode, type Kind, type Line, type NetworkFee, type Period, type Proof, type ReadRequest, type Receive, type ReceiveRequest, type Shows, type SyncAnswer, type SyncRequest } from "./adapter.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LIBRARY = resolve(HERE, "..");

/** A refusal or failure, with the code of spec/adapter.md: from the door's own checks or from the adapter. */
export class DoorError extends Error {
    constructor(readonly code: ErrorCode | "contract-broken", message: string) { super(message); }
}

// ---- schemas --------------------------------------------------------------------------------------------------------

// strict, except that `required` may name properties defined beside it (grant.schema.json: an account, or assets)
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
for (const f of readdirSync(join(LIBRARY, "spec/schema")).filter(f => f.endsWith(".schema.json")))
    ajv.addSchema(JSON.parse(readFileSync(join(LIBRARY, "spec/schema", f), "utf8")));
const schema = (name: string): ValidateFunction => ajv.getSchema(`https://github.com/SharpeCustodian/confidential-books/spec/schema/${name}.schema.json`)!;
const S = { grant: schema("grant"), movement: schema("movement"), adapter: schema("adapter"), request: schema("request"),
    result: schema("result"), receipt: schema("receipt"), case: schema("case"), sync: schema("sync"), follow: schema("follow"),
    access: schema("access"), view: schema("view"), summary: schema("summary"), receive: schema("receive"), paymentRequest: schema("payment-request"), confirm: schema("confirm"), proof: schema("proof") };
const why = (v: ValidateFunction) => (v.errors ?? []).slice(0, 4).map(e => `${e.instancePath || "(top)"} ${e.message}`).join("; ");
export function valid<T>(kind: keyof typeof S, value: unknown, what: string, code: ErrorCode | "contract-broken" = "request-invalid"): T {
    if (!S[kind](value)) throw new DoorError(code, `${what} does not follow the specification: ${why(S[kind])}`);
    return value as T;
}

/** A file that says it is JSON, read; a damaged one is refused by its name. */
export function parsed(body: Buffer, what: string, code: ErrorCode | "contract-broken" = "request-invalid"): any {
    try { return JSON.parse(body.toString("utf8")); } catch (e) { throw new DoorError(code, `${what} is not JSON, or is damaged: ${(e as Error).message}`); }
}

// ---- adapters -------------------------------------------------------------------------------------------------------

export interface Method { scope: "account" | "asset"; revocable: "network" | "forward" | "none"; material: boolean; statement?: boolean; receive?: "address" | "note"; proves?: Kind[];
    /** where it is not the reader's own: what is there for anyone to see, beside what is not */
    family?: Grant["family"];
    /** whether it can list the network fees, where they are paid in another coin than what is read */
    fees?: boolean }
export interface Manifest {
    version: "read-adapter/0"; name: string; release: string; family: Grant["family"]; methods: Record<string, Method>;
    networks: string[]; history: "full" | "retained" | "watch"; positions: string; actions: ("read" | "check" | "watch" | "sync" | "receive" | "confirm")[];
    settings?: Record<string, { required: boolean; meaning: string }>; requires?: Record<string, string>; run: string[];
    /** how many endpoints it asks, where that is not two */
    endpoints?: number;
}
export interface Installed { dir: string; manifest: Manifest }

/** Every adapter under the roots: each folder holding an adapter.json. */
export function findAdapters(roots: string[]): Installed[] {
    const found: Installed[] = [];
    for (const root of roots) {
        if (!existsSync(root)) throw new DoorError("request-invalid", `no folder ${root}`);
        for (const name of readdirSync(root).sort()) {
            const dir = join(root, name), file = join(dir, "adapter.json");
            if (!existsSync(file)) continue;
            const manifest = valid<Manifest>("adapter", parsed(readFileSync(file), file, "contract-broken"), file, "contract-broken");
            const twin = found.find(f => f.manifest.name === manifest.name);
            if (twin) throw new DoorError("contract-broken", `two adapters are named ${manifest.name}: ${twin.dir} and ${dir}`);
            for (const m of Object.keys(manifest.methods)) {
                const other = found.find(f => Object.hasOwn(f.manifest.methods, m));
                if (other) throw new DoorError("contract-broken", `two adapters read ${m}: ${other.manifest.name} and ${manifest.name}`);
            }
            found.push({ dir, manifest });
        }
    }
    return found;
}

/** The network a grant is on: its account's, or its first asset's (CAIP-2). */
export function networkOf(grant: Pick<Grant, "account" | "assets">): string {
    const id = grant.account ?? grant.assets![0];
    const [ns, ref] = id.split(/[:/]/);
    const network = `${ns}:${ref}`;
    for (const a of grant.assets ?? [])
        if (!a.startsWith(`${network}/`)) throw new DoorError("request-invalid", `the grant's asset ${a} is not on its network ${network}`);
    return network;
}
const onNetwork = (manifest: Manifest, network: string) =>
    manifest.networks.some(n => n === network || (n.endsWith(":*") && network.startsWith(n.slice(0, -1))));

// ---- the request ----------------------------------------------------------------------------------------------------

export interface Ask {
    action: ReadRequest["action"];
    grant: unknown;
    /** the file it is in, or itself: what is held in memory is never written to one */
    material: string | Buffer | null;
    period?: { from?: string; until?: string };
    positions?: ReadRequest["positions"];
    endpoints: string[];
    settings?: Record<string, unknown>;
    state?: string;
    references?: string[];
    /** a proof as well, showing this much, where the method makes one */
    prove?: "movements" | Shows;
    /** the network fees as well */
    fees?: boolean;
    now?: Date;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

const familyOf = (m: Manifest, method: Method) => method.family ?? m.family;

/** The checks that any use of a grant begins with: the grant, the method against the manifest, the network, the material against
    the grant's fingerprint, the statement. */
function forGrant(given: unknown, material: string | Buffer | null | undefined, adapters: Installed[]): { grant: Grant; adapter: Installed; m: Manifest; method: Method } {
    const grant = valid<Grant>("grant", given, "the grant");
    const adapter = adapterFor(adapters, grant.method), m = adapter.manifest, method = m.methods[grant.method];
    if (grant.family !== familyOf(m, method)) throw new DoorError("request-invalid", `${grant.method} is ${familyOf(m, method)}, the grant says ${grant.family}`);
    if (grant.revocable !== method.revocable)
        throw new DoorError("request-invalid", `${grant.method} is revocable "${method.revocable}", the grant says "${grant.revocable}"`);
    if (method.scope === "account" && !grant.account) throw new DoorError("request-invalid", `${grant.method} reads one account: the grant must name it`);
    if (method.scope === "asset" && !grant.assets) throw new DoorError("request-invalid", `${grant.method} reads an asset's accounts: the grant must name the assets`);
    const network = networkOf(grant);
    if (!onNetwork(m, network)) throw new DoorError("method-unsupported", `the ${m.name} adapter does not read ${network}`);

    if (method.material) {
        if (!material) throw new DoorError("material-refused", `${grant.method} needs the grant's material`);
        if (!grant.material) throw new DoorError("request-invalid", `${grant.method} uses material: the grant must name its fingerprint`);
        if (typeof material === "string" && !existsSync(material)) throw new DoorError("material-refused", "the material file does not exist");
        if (`sha256:${sha256(typeof material === "string" ? readFileSync(material) : material)}` !== grant.material.fingerprint)
            throw new DoorError("material-refused", "the material is not the grant's: its SHA-256 differs from the grant's fingerprint");
    } else if (material) throw new DoorError("request-invalid", `${grant.method} uses no material`);
    if (method.statement && !grant.statement)
        throw new DoorError("request-invalid", `${grant.method}: nothing on the network ties this key to an account, so the grant needs the account's signed statement (cbooks statement prints what to sign)`);
    if (!method.statement && grant.statement) throw new DoorError("request-invalid", `${grant.method} needs no statement: the network ties its material to the account`);
    return { grant, adapter, m, method };
}

/** Everything checked before an adapter reads (spec/adapter.md): the grant and its material, the period within the grant's, the
    settings. Material held in memory comes back as `secret`, for `run` to hand over; `short` says where less is read than was asked. */
export function prepare(ask: Ask, adapters: Installed[]): { adapter: Installed; request: ReadRequest; secret?: Buffer; short: string[] } {
    const { grant, adapter, m, method } = forGrant(ask.grant, ask.material, adapters);
    if (!m.actions.includes(ask.action)) throw new DoorError("request-invalid", `the ${m.name} adapter does not answer ${ask.action}`);
    // a proof is of one account. Where totals cannot be proven the balances may be, whose difference they must make up
    const can = (shows: "movements" | Shows) => method.proves?.includes(kindOf(shows)), wanted = ask.action === "read" && grant.account ? ask.prove : undefined;
    const prove = wanted && (can(wanted) ? wanted : wanted === "totals" && can("balances") ? "balances" : undefined);

    if (ask.fees && !method.fees) throw new DoorError("request-invalid", `${grant.method} lists no network fees: they are in its movements, or the ${m.name} adapter does not read them`);

    const now = ask.now ?? new Date();
    const asked = { from: ask.period?.from ?? grant.from, until: ask.period?.until ?? grant.until ?? iso(now) };
    const from = Date.parse(asked.from) > Date.parse(grant.from) ? asked.from : grant.from;
    const until = grant.until && Date.parse(grant.until) < Date.parse(asked.until) ? grant.until : asked.until;
    if (!(Date.parse(from) < Date.parse(until))) throw new DoorError("period-unavailable", `the period asked is outside the grant (${grant.from} to ${grant.until ?? "revoked"})`);

    const other = (a: string, b: string) => Date.parse(a) !== Date.parse(b), short = [...(other(from, asked.from) && ask.period?.from ? [`the grant begins at ${grant.from}: nothing from before it was read, though ${ask.period.from} was asked`] : []),
        ...(other(until, asked.until) && ask.period?.until ? [`the grant ends at ${grant.until}: nothing from after it was read, though ${ask.period.until} was asked`] : [])];

    checkAsked(m, ask.endpoints, ask.settings ?? {});
    if (m.history === "watch" && !ask.state) throw new DoorError("request-invalid", `the ${m.name} adapter reads what it watched: give it its state folder`);

    const request: ReadRequest = { version: "read-request/0", action: ask.action, grant, material: !ask.material ? null : typeof ask.material === "string" ? resolve(ask.material) : IN_MEMORY,
        period: { from: wholeSecond(from, Math.ceil), until: wholeSecond(until, Math.floor) }, ...(ask.positions ? { positions: ask.positions } : {}),
        endpoints: ask.endpoints, settings: ask.settings ?? {}, ...(ask.state ? { state: resolve(ask.state) } : {}),
        // only where an invoice may have an address of its own does the reader need to be told of them
        ...(ask.references?.length && method.receive === "address" ? { references: [...new Set(ask.references)] } : {}),
        ...(prove ? { prove } : {}), ...(ask.fees && ask.action === "read" ? { fees: true } : {}) };
    return { adapter, request: valid<ReadRequest>("request", request, "the request"), ...(ask.material && typeof ask.material !== "string" ? { secret: ask.material } : {}), short };
}
const IN_MEMORY = "(held in memory)";
function adapterFor(adapters: Installed[], method: string): Installed {
    const adapter = adapters.find(a => Object.hasOwn(a.manifest.methods, method));
    if (!adapter) throw new DoorError("method-unsupported", `no adapter reads the method ${method}`);
    return adapter;
}
/** The endpoints and the settings, against what the adapter asks and has. One that asks a single endpoint would leave a second unasked, and
    whoever gave it would take the books for confirmed by it. */
function checkAsked(m: Manifest, endpoints: string[], given: Record<string, unknown>): void {
    if (m.endpoints === 1 && endpoints.length > 1) throw new DoorError("request-invalid", `the ${m.name} adapter asks one endpoint, and would not ask the second: give it one`);
    for (const [name, s] of Object.entries(m.settings ?? {}))
        if (s.required && (given[name] === undefined || given[name] === "")) throw new DoorError("request-invalid", `the ${m.name} adapter needs the setting "${name}": ${s.meaning}`);
    for (const name of Object.keys(given))
        if (!Object.hasOwn(m.settings ?? {}, name)) throw new DoorError("request-invalid", `the ${m.name} adapter has no setting "${name}"`);
}
/** Periods are to the second; a fraction is rounded inwards, never outside the grant. */
export const wholeSecond = (t: string, round: (n: number) => number) => iso(new Date(round(Date.parse(t) / 1000) * 1000));

// ---- running ----------------------------------------------------------------------------------------------------------

/** `began` is when the adapter was started: what it read was the network's present then, however long the read took. */
export interface Ran { result: Record<string, unknown>; exit: number | null; log: string; began: number }
/** `echo` passes the adapter's log on to standard error; `said` gets each piece of it, whole lines at a time. An adapter that
    has not answered after `timeoutMs`, or has logged nothing for `quietMs`, is ended. `secret` is material held in memory. */
export interface RunOptions { secret?: Buffer; timeoutMs?: number; quietMs?: number; echo?: boolean; said?: (lines: string) => void; signal?: AbortSignal }

/** A file whose contents are never on the disk: whoever opens it first is given the text, and no one after. */
function handed(text: Buffer): { path: string; over(): void } {
    const dir = mkdtempSync(join(tmpdir(), "cbooks-")), path = join(dir, "material"), done = () => rmSync(dir, { recursive: true, force: true });       // 0700, as mkdtemp makes it
    if (spawnSync("mkfifo", ["-m", "600", path]).status !== 0) { done(); throw new DoorError("internal", "material held in memory is handed over by a named pipe, and this system makes none (mkfifo)"); }
    let unread = true;
    const given = open(path, "w").then(async f => { try { if (unread) await f.writeFile(text); } finally { await f.close(); } }).catch(() => { /* it went away without reading */ });
    // opening it for the writer waits for a reader: one that never came is stood in for
    return { path, over() { unread = false; try { const end = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); void given.finally(() => closeSync(end)); } catch { /* gone */ } done(); } };
}

/** Run the adapter on one request: the request on its standard input, its result on standard output, its log on
    standard error (kept, and passed on as it comes when asked for). Keys in the endpoints' addresses are cut from
    both: a failed request's message often repeats its address. */
export function run(adapter: Installed, request: ReadRequest | SyncRequest | ReceiveRequest | ConfirmRequest, opts: RunOptions = {}): Promise<Ran> {
    const need = adapter.manifest.requires?.node;
    if (need && !satisfies(process.versions.node, need))
        throw new DoorError("request-invalid", `the ${adapter.manifest.name} adapter needs Node ${need}; this is ${process.versions.node}`);
    return new Promise((done, fail) => {
        const [cmd, ...args] = adapter.manifest.run, began = Date.now(), material = opts.secret && handed(opts.secret);
        const child = spawn(cmd, args, { cwd: adapter.dir, stdio: ["pipe", "pipe", "pipe"], env: process.env });
        const keys = endpointKeys(request.endpoints ?? []), without = (text: string) => keys.reduce((t, k) => t.replaceAll(k, "(key)"), text), plain = (text: string) => without(withoutPaths(text));
        let out = "", log = "", rest = "", ended = "", quiet: NodeJS.Timeout | undefined;
        const end = (why: string) => { ended = why; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 10_000).unref(); };
        const heard = () => { clearTimeout(quiet); if (opts.quietMs) quiet = setTimeout(end, opts.quietMs, `has said nothing for ${opts.quietMs / 60_000} minutes`); };
        const limit = opts.timeoutMs ? setTimeout(end, opts.timeoutMs, `did not answer within ${opts.timeoutMs / 60_000} minutes (--timeout)`) : undefined;
        const stop = () => child.kill("SIGINT"), over = () => { material?.over(); clearTimeout(limit); clearTimeout(quiet); opts.signal?.removeEventListener("abort", stop); };
        opts.signal?.addEventListener("abort", stop);
        heard();
        child.stdout.setEncoding("utf8").on("data", (s: string) => { try { out += s; } catch { out = ""; if (!ended) end(`answered ${TOO_LONG}`); } });
        const said = (lines: string) => { log += lines; if (opts.echo) process.stderr.write(lines); if (lines) opts.said?.(lines); };
        child.stderr.setEncoding("utf8").on("data", (s: string) => { heard(); const line = (rest += s).lastIndexOf("\n") + 1; said(plain(rest.slice(0, line))); rest = rest.slice(line); });
        child.stdin.on("error", () => { /* it ended before reading the request: what it answered, or did not, says why */ });
        child.on("error", e => { over(); fail(new DoorError("internal", `the ${adapter.manifest.name} adapter did not start: ${e.message}`)); });
        child.on("close", exit => {
            over();
            said(plain(rest));
            if (ended) return fail(Object.assign(new DoorError("internal", `the ${adapter.manifest.name} adapter ${ended}`), { log }));
            const last = without(out).trim().split("\n").at(-1)!;
            let result: { error?: { message?: unknown } } & Record<string, unknown>;
            try { result = JSON.parse(last); if (typeof result?.error?.message === "string") result.error.message = withoutPaths(result.error.message); }
            catch { return fail(Object.assign(new DoorError("contract-broken", `the ${adapter.manifest.name} adapter answered no result (exit ${exit})`), { log })); }
            done({ result, exit, log, began });
        });
        child.stdin.end(JSON.stringify(material ? { ...request, material: material.path } : request));
    });
}

/** The parts of the endpoints' addresses that may be keys: a password, a long piece of the path, a query's values. */
function endpointKeys(urls: string[]): string[] {
    return urls.flatMap(url => {
        let u: URL; try { u = new URL(url); } catch { return []; }
        const plain = (k: string) => { try { return decodeURIComponent(k); } catch { return k; } };       // a stray % is no escape
        return [u.password, u.username, ...u.pathname.split("/"), ...u.searchParams.values()].flatMap(k => [k, plain(k)]).filter(k => k.length >= 16);
    });
}

/** ">=20" and the like: enough for the requirements manifests state. */
function satisfies(version: string, range: string): boolean {
    const m = /^>=\s*(\d+)(?:\.(\d+))?/.exec(range);
    if (!m) return true;
    const [maj, min] = version.split(".").map(Number);
    return maj > Number(m[1]) || (maj === Number(m[1]) && min >= Number(m[2] ?? 0));
}

// ---- being paid ---------------------------------------------------------------------------------------------------------

/** How a payment of one invoice is to be made to a grant's account (spec/payment-request.md). Where the network gives it nothing
    of its own to be known by, it is paid to the account, and known by its amount. */
export async function receive(ask: { grant: unknown; material?: string | null; asset: string; reference: string; amount?: string; endpoints: string[]; settings?: Record<string, unknown> }, adapters: Installed[], opts: RunOptions = {}): Promise<Receive> {
    const { grant, adapter, m, method } = forGrant(ask.grant, ask.material, adapters);
    if (!grant.account) throw new DoorError("request-invalid", "this grant reads every account on an asset: the one to be paid asks with its own");
    if (grant.assets && !grant.assets.some(a => sameId(a, ask.asset))) throw new DoorError("request-invalid", `${ask.asset} is not one of the grant's assets`);
    if (!method.receive) return { to: decodeURIComponent(grant.account.split(":").slice(2).join(":")), carry: { in: "nothing" } };
    const request = valid<ReceiveRequest>("receive", { version: "receive-request/0", grant, material: ask.material ? resolve(ask.material) : null, asset: ask.asset, reference: ask.reference, ...(ask.amount ? { amount: ask.amount } : {}),
        endpoints: ask.endpoints, settings: ask.settings ?? {} }, "the request");
    checkAsked(m, ask.endpoints, request.settings);
    const ran = await run(adapter, request, opts), result = valid<{ error?: { code: ErrorCode; message: string }; receive?: Receive }>("result", ran.result, `the ${m.name} adapter's answer`, "contract-broken");
    leakCheck(ran, request, m.name);
    if (result.error) throw new DoorError(result.error.code, result.error.message);
    if (ran.exit !== 0 || !result.receive || result.receive.carry.in !== method.receive) throw new DoorError("contract-broken", `the ${m.name} adapter did not say how to be paid (exit ${ran.exit})`);
    return result.receive;
}

// ---- keeping a source's public history ----------------------------------------------------------------------------------

/** A source of public history to keep (spec/history.md): which method reads it, and where. */
export interface Source { method: string; network: string; asset?: string; endpoints: string[]; settings?: Record<string, unknown> }

/** Bring one source's history in the state folder up to the network's present. No grant, and no one's key. */
export async function sync(source: Source, state: string, adapters: Installed[], opts: RunOptions = {}): Promise<SyncAnswer> {
    const adapter = adapterFor(adapters, source.method), m = adapter.manifest;
    if (!m.actions.includes("sync")) throw new DoorError("request-invalid", `the ${m.name} adapter replays no public history: there is nothing to keep for ${source.method}`);
    if (!onNetwork(m, source.network)) throw new DoorError("method-unsupported", `the ${m.name} adapter does not read ${source.network}`);
    if (source.asset && !source.asset.startsWith(`${source.network}/`)) throw new DoorError("request-invalid", `${source.asset} is not on ${source.network}`);
    checkAsked(m, source.endpoints, source.settings ?? {});
    const request = valid<SyncRequest>("sync", { version: "sync-request/0", method: source.method, network: source.network, ...(source.asset ? { asset: source.asset } : {}),
        endpoints: source.endpoints, settings: source.settings ?? {}, state: resolve(state) }, "the sync request");
    const ran = await run(adapter, request, opts);
    const result = valid<{ error?: { code: ErrorCode; message: string }; sync?: SyncAnswer }>("result", ran.result, `the ${m.name} adapter's answer`, "contract-broken");
    if (result.error) throw new DoorError(result.error.code, result.error.message);
    if (ran.exit !== 0 || !result.sync) throw new DoorError("contract-broken", `the ${m.name} adapter did not say what it kept (exit ${ran.exit})`);
    return result.sync;
}

// ---- reading again without a key ----------------------------------------------------------------------------------------

/** What someone else's read was of, and the proof that came with it. */
export interface AskToConfirm { method: string; grant: string; account: string; assets?: string[]; period: Period; proof: Proof; settings?: Record<string, unknown>; endpoints: string[]; state?: string }

/** Read the same again with the proof where the key was (spec/proof.md): from the network, by the same adapter. What comes back is
    an ordinary read, checked as any is, to be set beside the books it is a proof of. */
export async function confirm(ask: AskToConfirm, adapters: Installed[], opts: RunOptions = {}): Promise<Review> {
    const { ran, adapter, method } = await confirming(ask, "movements", adapters, opts);
    return answered(ran, adapter, { grant: ask.grant, account: ask.account, assets: ask.assets, scope: method.scope, family: familyOf(adapter.manifest, method), period: ask.period, read: true }, new Date());
}
/** The same of a proof that shows less than every movement (spec/summary.md): the account's line in each asset, with what is shown of it. */
export async function confirmLess(ask: AskToConfirm & { shows: Shows }, adapters: Installed[], opts: RunOptions = {}): Promise<{ lines: Line[]; covered: Covered; notes: string[] }> {
    const { ran, adapter } = await confirming(ask, ask.shows, adapters, opts), result = resultOf(ran, adapter), lines = result.summary;
    if (!lines) throw new DoorError("contract-broken", `the ${adapter.manifest.name} adapter was asked for a summary and answered something else`);
    const stray = lines.find((l, i) => !sameId(l.account, ask.account) || (ask.assets && !ask.assets.some(a => sameId(a, l.asset))) || lines.findIndex(x => sameId(x.asset, l.asset)) !== i);
    if (stray) throw new DoorError("contract-broken", `the ${adapter.manifest.name} adapter answered with ${stray.account} in ${stray.asset}, which was not asked for, or is there twice`);
    return { lines, covered: result.covered!, notes: result.notes ?? [] };
}
async function confirming(ask: AskToConfirm, shows: "movements" | Shows, adapters: Installed[], opts: RunOptions): Promise<{ ran: Ran; adapter: Installed; method: Method }> {
    const adapter = adapterFor(adapters, ask.method), m = adapter.manifest, method = m.methods[ask.method];
    if (!method.proves?.includes(kindOf(shows))) throw new DoorError("request-invalid", `the ${m.name} adapter reads no proof of ${called(shows)} with ${ask.method}`);
    const request = valid<ConfirmRequest>("confirm", { version: "confirm-request/0", method: ask.method, grant: ask.grant, account: ask.account, ...(ask.assets ? { assets: ask.assets } : {}), period: ask.period, proof: ask.proof, shows,
        endpoints: ask.endpoints, settings: ask.settings ?? {}, ...(ask.state ? { state: resolve(ask.state) } : {}) }, "the request to confirm");
    if (!onNetwork(m, ask.account.split(":").slice(0, 2).join(":"))) throw new DoorError("method-unsupported", `the ${m.name} adapter does not read ${ask.account}`);
    checkAsked(m, ask.endpoints, request.settings);
    return { ran: await run(adapter, request, opts), adapter, method };
}

/** How books shown differ from those read again, in words; nothing where they are the same. `unproven` is what the proof does not
    show either way: no one can say from it that it is wrong, nor that it is right. */
export interface Differences { wrong: string[]; hidden: string[]; balances: string[]; unproven: string[] }
export function differences(shown: Pick<Review, "movements" | "balances">, found: Pick<Review, "movements" | "balances">): Differences {
    const d: Differences = { wrong: [], hidden: [], balances: [], unproven: [] }, real = (r: Pick<Review, "movements">) => r.movements.filter(m => m.movement !== "opening"), left = real(found);
    // all that is the network's to say of a movement; not how it was read, which a proof does in its own way
    const low = (x: string) => (x.startsWith("eip155:") || /^0x[0-9a-fA-F]+$/.test(x) ? x.toLowerCase() : x);
    const facts = (m: Movement) => [m.account, m.asset, m.time_utc, m.block, m.transaction, m.movement, m.visibility, m.party, m.amount, m.reference ?? "", m.via ?? ""].map(low);
    const is = (a: Movement, b: Movement) => JSON.stringify(facts(a)) === JSON.stringify(facts(b)), says = (m: Movement) => `${m.movement} ${m.checks.startsWith("COULD NOT READ") ? "(an amount not opened)" : m.amount} at ${m.time_utc} in ${m.transaction}`;
    const take = (which: (x: Movement) => boolean) => { const i = left.findIndex(which); return i < 0 ? undefined : left.splice(i, 1)[0]; };
    const pairs = real(shown).map(m => ({ m, x: take(x => is(x, m)) }));
    for (const p of pairs) p.x ??= take(x => x.transaction === p.m.transaction && x.movement === p.m.movement);
    for (const { m, x } of pairs) {
        if (!x) { d.wrong.push(`the books show ${says(m)}, and the network has no such movement`); continue; }
        // an amount nothing opens is neither right nor wrong; all else about the movement still is
        const shut = x.checks.startsWith("COULD NOT READ"), other = facts(x).filter((v, i) => v !== facts(shut ? { ...m, amount: x.amount } : m)[i]);
        if (shut && !m.checks.startsWith("COULD NOT READ")) d.unproven.push(`the books show ${says(m)}, and the proof does not open it: ${x.checks.slice(16)}`);
        if (other.length) d.wrong.push(x.amount !== m.amount && !shut ? `the books show ${says(m)}, and on the network it is ${x.amount}` : `the books show ${says(m)}, and the network has it otherwise: ${other.join(", ")}`);
        else if (/\d/.test(x.balance_after) && /\d/.test(m.balance_after) && rawUnits(x.balance_after, 38) !== rawUnits(m.balance_after, 38)) d.wrong.push(`the books say ${m.balance_after} was held after ${says(m)}, and it was ${x.balance_after}`);
    }
    // an opening record is no movement: what it says was held is what the proof must show was
    const held = new Map(found.balances.map(b => [keyOf(b), b]));
    for (const m of shown.movements.filter(m => m.movement === "opening")) {
        const x = held.get(keyOf(m));
        if (!x) d.unproven.push(`the books begin with ${m.amount} of ${m.asset}, and the proof shows no balance`);
        else if (rawUnits(x.opening, 38) !== rawUnits(m.amount, 38)) d.balances.push(`the books begin with ${m.amount} of ${m.asset}, and on the network it was ${x.opening}`);
    }
    d.hidden = left.map(x => `the network has a movement the books do not show: ${says(x)}`);
    for (const b of shown.balances) {
        const x = held.get(keyOf(b));
        if (!x) d.unproven.push(`the books take ${b.account} in ${b.asset} from ${b.opening} to ${b.closing}, and the proof shows no balance`);
        else if (rawUnits(x.opening, 38) !== rawUnits(b.opening, 38) || rawUnits(x.closing, 38) !== rawUnits(b.closing, 38)) d.balances.push(`the books take ${b.account} in ${b.asset} from ${b.opening} to ${b.closing}, and on the network it went from ${x.opening} to ${x.closing}`);
    }
    return d;
}

// ---- the answer -----------------------------------------------------------------------------------------------------

export interface Review { movements: Movement[]; covered: Covered; balances: { account: string; asset: string; opening: string; closing: string }[];
    problems: string[]; notes: string[]; proof?: Proof; fees?: NetworkFee[] }

/** Everything checked after an adapter answers (spec/adapter.md). A broken contract (the answer cannot be trusted) is
    thrown; problems with the money (reads that disagree, books that do not tie out, a period not covered) are returned,
    to be reported with the books. */
export function review(ran: Ran, request: ReadRequest, adapter: Installed, now = new Date(), secret?: Buffer): Review {
    const { grant: g, period, positions } = request, open = request.endpoints.filter(inTheOpen).map(host);
    const method = adapter.manifest.methods[g.method];
    const r = answered(ran, adapter, { grant: g.id, account: g.account, assets: g.assets, scope: method.scope, family: familyOf(adapter.manifest, method), fees: request.fees, period, positions,
        leaks: () => leakCheck(ran, request, adapter.manifest.name, secret), read: request.action === "read" }, now);
    if (open.length) r.notes.push(`${open.join(" and ")} ${open.length > 1 ? "were" : "was"} asked over plain http: whoever is between can see which account is read, and change the answers`);
    return r;
}
/** Whether an endpoint is asked with nothing to keep others from listening, or from answering in its place; one on this computer, or on
    a private network, is the owner's own business. */
const inTheOpen = (url: string): boolean => { try { const u = new URL(url); return /^(http|ws):$/.test(u.protocol) && !/^(localhost|.*\.(localhost|local|internal)|127\..*|10\..*|192\.168\..*|172\.(1[6-9]|2\d|3[01])\..*|\[(::1|f[cd].*)\])$/i.test(u.hostname); } catch { return false; } };
/** What was asked, as its answer is held to it; `leaks` looks for material in the answer, where there was any. */
interface Asked { grant: string; account?: string; assets?: string[]; scope: Method["scope"]; family: Grant["family"]; fees?: boolean; period: Period; positions?: ReadRequest["positions"]; leaks?(): void; read: boolean }
/** The answer as it must be, whatever it was asked: one of the specification's, of this adapter's own release, and no error. */
function resultOf(ran: Ran, adapter: Installed, leaks?: () => void) {
    const name = adapter.manifest.name;
    const result = valid<{ error?: { code: ErrorCode; message: string }; adapter: { name: string; release: string }; movements?: Movement[];
        balances?: Review["balances"]; summary?: Line[]; covered?: Covered; notes?: string[]; problems?: string[]; check?: unknown; proof?: Proof; fees?: NetworkFee[] }>("result", ran.result, `the ${name} adapter's answer`, "contract-broken");
    leaks?.();
    if (result.error) throw new DoorError(result.error.code, result.error.message);
    if (ran.exit !== 0) throw new DoorError("contract-broken", `the ${name} adapter answered a result but exited with ${ran.exit}`);
    if (result.adapter.name !== name || result.adapter.release !== adapter.manifest.release)
        throw new DoorError("contract-broken", `the answer names ${result.adapter.name} ${result.adapter.release}, not ${name} ${adapter.manifest.release}`);
    return result;
}
function answered(ran: Ran, adapter: Installed, asked: Asked, now: Date): Review {
    const result = resultOf(ran, adapter, asked.leaks);
    if (!asked.read) return { movements: [], covered: asked.period, balances: [], problems: [], notes: result.notes ?? [] };

    const { family } = asked, from = Date.parse(asked.period.from), until = Date.parse(asked.period.until);
    const outside = (x: { account: string; asset: string }) =>
        (asked.scope === "account" || asked.account) && !sameId(x.account, asked.account) ? `on ${x.account}, outside the grant's account`
            : asked.assets && !asked.assets.some(a => sameId(a, x.asset)) ? `in ${x.asset}, outside the grant's assets` : "";
    const movements = result.movements;
    if (!movements) throw new DoorError("contract-broken", `the ${adapter.manifest.name} adapter was asked for movements and answered something else`);
    const problems = checkBooks(movements, result.balances ?? [], { from, until, outside,
        wrong: m => m.grant !== asked.grant ? `names the grant ${m.grant}, not ${asked.grant}` : m.family !== family ? `is ${m.family}, the grant ${family}` : "" });

    // what was covered against what was asked: a read stopped short for a reason is a problem; one cut short by the
    // network's present (a month still running) is a note; any other shortfall in the past is a problem
    const covered = result.covered!, notes = [...(result.notes ?? [])];
    add(problems, result.problems ?? []);
    const beyond = movements.find(m => Date.parse(m.time_utc) < Date.parse(covered.from) || Date.parse(m.time_utc) >= Date.parse(covered.until));
    if (beyond) throw new DoorError("contract-broken", `a movement is at ${beyond.time_utc}, and the read says it covers ${covered.from} to ${covered.until}`);
    if (!result.fees !== !asked.fees) throw new DoorError("contract-broken", `the ${adapter.manifest.name} adapter ${asked.fees ? "was asked for the network fees, and lists none" : "lists network fees that nobody asked for"}`);
    const paid = new Set<string>(), network = networkOf(asked);
    for (const f of result.fees ?? []) {
        const t = Date.parse(f.time_utc), why = t < Date.parse(covered.from) || t >= Date.parse(covered.until) ? `is at ${f.time_utc}, and the read covers ${covered.from} to ${covered.until}`
            : !f.asset.startsWith(`${network}/`) ? `is in ${f.asset}, which is not on ${network}` : asked.assets?.some(a => sameId(a, f.asset)) ? "is in what is read, where it is a movement" : paid.has(f.transaction) ? "is there twice" : "";
        if (why) throw new DoorError("contract-broken", `the fee of ${f.transaction} ${why}`);
        paid.add(f.transaction);
    }
    const undoable = covered.final ? movements.filter(m => Date.parse(m.time_utc) > Date.parse(covered.final!)).length : 0;
    if (undoable) notes.push(`${undoable} of the movements ${undoable === 1 ? "is" : "are"} from after ${covered.final}, in blocks the network can still undo: read again before anything rests on ${undoable === 1 ? "it" : "them"}`);
    if (Date.parse(covered.from) > from && !asked.positions?.first) problems.push(`the read began at ${covered.from}, after the period's start ${asked.period.from}`);
    if (covered.stopped) problems.push(`the read stopped at ${covered.until}: ${covered.stopped}`);
    else if (Date.parse(covered.until) < until && !asked.positions?.last) {
        if (until > now.getTime() && Date.parse(covered.until) >= Math.min(ran.began, now.getTime()) - 120_000) notes.push(`covered until ${covered.until}: the period has not ended`);
        else problems.push(`the read covered until ${covered.until}, short of the period's end ${asked.period.until}`);
    }
    return { movements, covered, balances: result.balances ?? [], problems, notes, ...(result.proof ? { proof: result.proof } : {}), ...(result.fees ? { fees: result.fees } : {}) };
}

/** What must hold of any movements and their balances, whoever hands them over: each within its scope and period (`outside` and
    `wrong` say what is not), in order, its `checks` what its reads give, and the balances what the movements make. A broken
    record is thrown; what is wrong with the money is returned. */
export function checkBooks(movements: Movement[], balances: Review["balances"], o: { from: number; until: number;
    outside(x: { account: string; asset: string }): string; wrong?(m: Movement): string }): string[] {
    const problems: string[] = [];
    const broken = (m: Movement, i: number, what: string) => new DoorError("contract-broken", `movement ${i + 1} (${m.transaction || m.movement}) ${what}`);
    movements.forEach((m, i) => {
        const wrong = o.wrong?.(m);
        if (wrong) throw broken(m, i, wrong);
        if (o.outside(m)) throw broken(m, i, `is ${o.outside(m)}`);
        const t = Date.parse(m.time_utc);
        if (!(t >= o.from && t < o.until)) throw broken(m, i, `is at ${m.time_utc}, outside the period read`);
        if (i && t < Date.parse(movements[i - 1].time_utc)) throw broken(m, i, `is at ${m.time_utc}, before the movement listed ahead of it`);
        if (/[1-9]/.test(m.amount) && m.amount.startsWith("-") === COMES_IN[m.movement]) throw broken(m, i, `is "${m.movement}" and its amount is ${m.amount}: money in is positive, and money out negative`);
        const agreed = expectedChecks(m.reads, m.amount);
        if (m.movement === "opening") {
            if (m.checks !== "opening balance") throw broken(m, i, `is an opening balance but its checks say "${m.checks}"`);
        } else if (m.checks.startsWith("two reads agree") || m.checks === ONE_AND_TOTAL) {
            if (m.checks !== agreed) throw broken(m, i, `says "${m.checks}" but its reads give "${agreed}"`);
        } else if (m.checks.startsWith("ONE READ ONLY: ")) {
            // one, or any number that are all of a total: none of them is of this amount
            if (!m.reads.length || m.reads.some(r => r.amount !== m.amount) || (m.reads.length > 1 && m.reads.some(r => r.of !== "total"))) throw broken(m, i, `says one read but carries ${m.reads.length} reads, or a read of another amount`);
        } else if (m.checks === "opening balance") throw broken(m, i, "is not an opening record but says \"opening balance\"");
        if (isProblem(m.checks)) problems.push(`${m.time_utc} ${m.movement} ${m.amount}: ${m.checks}`);
    });

    // for each account and asset: opening plus movements equals closing, and the balance after each movement, where it is
    // stated, is the one they make. A movement that is a problem is named as one already: the balance stated after it is believed, and
    // the sum goes on from there; where none is, after an amount that could not be read, it is unknown until one is
    const seen = new Set<string>(), moved = grouped(movements.filter(m => m.movement !== "opening"), keyOf);
    for (const b of balances) {
        if (o.outside(b)) throw new DoorError("contract-broken", `a balance is ${o.outside(b)}`);
        if (seen.has(keyOf(b))) throw new DoorError("contract-broken", `two balances are stated for ${b.account} in ${b.asset}`);
        seen.add(keyOf(b));
        const own = moved.get(keyOf(b)) ?? [];
        const stated = (m: Movement) => /^-?\d+(\.\d+)?$/.test(m.balance_after);
        const { scale, of } = scaled([b.opening, b.closing, ...own.flatMap(m => stated(m) ? [m.amount, m.balance_after] : [m.amount])]);
        let sum: bigint | null = of(b.opening);
        for (const m of own) {
            if (m.checks.startsWith("NOT SEEN IN THE BALANCE")) continue;             // it says itself that it is in no balance
            sum = sum === null || unread(m) ? null : sum + of(m.amount);
            if (sum === null || isProblem(m.checks)) { if (stated(m)) sum = of(m.balance_after); continue; }
            if (stated(m) && of(m.balance_after) !== sum) throw broken(m, movements.indexOf(m), `says the balance after it is ${m.balance_after}; the movements make it ${decimal(sum, scale)}`);
        }
        if (sum !== null && sum !== of(b.closing))
            problems.push(`COULD NOT CONFIRM: ${b.account} in ${b.asset}: opening ${b.opening} plus the movements is ${decimal(sum, scale)}, the closing balance ${b.closing}`);
    }
    return problems;
}

/** What `checks` must say for reads that agree (spec/movement.md, checks). */
function expectedChecks(reads: Read[], amount: string): string {
    if (reads.length < 2 || reads.some(r => r.amount !== amount)) return "(reads that do not agree with the amount)";
    return checkReads(reads);
}

/** Rule 5 of spec/adapter.md, checked where it can be: no secret in the material may appear in the answer or the log, as it
    is written or, for a number, in hex or in decimal. Public values a material file may also hold (an address, the grant's
    own accounts) are not secrets. */
function leakCheck(ran: Ran, request: { material: string | null; grant: Grant }, name: string, held?: Buffer): void {
    if (!request.material) return;
    const open = JSON.stringify(request.grant).toLowerCase(), said = `${JSON.stringify(ran.result)}\n${ran.log}`.toLowerCase(), tight = said.replace(/\s+/g, "");
    for (const secret of secretsIn(held?.toString("utf8") ?? readFileSync(request.material, "utf8")))
        if (!open.includes(secret) && (secret.startsWith("[") ? tight : said).includes(secret))
            throw new DoorError("contract-broken", `the ${name} adapter wrote some of the material in its answer or its log`);
}
/** The secret-shaped strings in a material file, whatever its form: long unbroken runs of hex, digits, base58 or base64 (a
    key, a seed, a token's parts), and a key written as a list of bytes. Readable text (a permit's name) is not a secret. */
function secretsIn(text: string): Set<string> {
    const found = new Set((text.match(/\[\s*\d+(\s*,\s*\d+){15,}\s*\]/g) ?? []).map(a => a.replace(/\s+/g, "")));
    for (const run of text.match(/[A-Za-z0-9+/=_-]{32,}/g) ?? []) {
        const s = run.toLowerCase().replace(/^0x/, "");
        if (/^[0-9a-f]{40}$/.test(s) || /^(.)\1*$/.test(s)) continue;           // an address; a run of zeros
        found.add(s);
        if (/^\d+$/.test(s)) found.add(BigInt(s).toString(16)); else if (/^[0-9a-f]+$/.test(s)) found.add(BigInt(`0x${s}`).toString());
    }
    return found;
}

// ---- the books ------------------------------------------------------------------------------------------------------

/** fees.csv (FORMAT.md): the network fees, each in the coin it was paid in. */
const feesCsv = (fees: NetworkFee[]): string => ["time_utc,transaction,asset,amount", ...fees.map(f => [f.time_utc, f.transaction, f.asset, f.amount].map(csvCell).join(","))].join("\n") + "\n";

/** The books and the receipt of the read (spec/adapter.md): ledger.csv, movements.json, read.json; and fees.csv, where the fees were asked for. */
export function writeRead(dir: string, request: ReadRequest, adapter: Installed, r: Review, readAt = new Date()): Record<string, unknown> {
    const files: Record<string, string> = { "ledger.csv": ledgerCsv(r.movements), "movements.json": JSON.stringify(r.movements, null, 2) + "\n" };
    if (r.balances.length) files["balances.json"] = JSON.stringify(r.balances, null, 2) + "\n";
    if (r.fees) files["fees.csv"] = feesCsv(r.fees);
    mkdirSync(dir, { recursive: true, mode: 0o700 });                 // books are no one else's to read
    // an earlier read's balances or fees, where this one states none; and its receipt first of all, as this one's is written last: a folder
    // with a receipt holds what the receipt says
    for (const f of ["read.json", "balances.json", "fees.csv"]) rmSync(join(dir, f), { force: true });
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
    const receipt = {
        version: "read-receipt/0", grant: request.grant.id, adapter: { name: adapter.manifest.name, release: adapter.manifest.release },
        period: request.period, covered: r.covered, endpoints: request.endpoints.map(host), read_at: iso(readAt),
        movements: r.movements.filter(m => m.movement !== "opening").length, problems: r.problems, notes: r.notes,
        files: Object.fromEntries(Object.entries(files).map(([f, body]) => [f, `sha256:${sha256(body)}`])),
    };
    valid("receipt", receipt, "the receipt", "contract-broken");
    writeFileSync(join(dir, "read.json"), JSON.stringify(receipt, null, 2) + "\n");
    return receipt;
}

/** What a read wrote to a folder, where it is still what the receipt beside it says: books are made from nothing else. */
export interface Receipt { grant: string; covered: Covered; read_at: string; problems: string[]; files: Record<string, string> }
export function readBack(dir: string): { receipt: Receipt; movements: Movement[]; balances: Review["balances"] } {
    const text = (f: string) => { try { return readFileSync(join(dir, f)); } catch { throw new DoorError("request-invalid", `there is no ${f} in ${dir}: a read that was not finished, or not a read's folder`); } };
    const receipt = valid<Receipt>("receipt", parsed(text("read.json"), `${dir}/read.json`), `${dir}/read.json`);
    const file = (f: string) => {
        const body = text(f);
        if (receipt.files[f] !== `sha256:${sha256(body)}`) throw new DoorError("request-invalid", `${dir}/${f} is not the file the read wrote: its receipt, read.json, names another. Read again`);
        return parsed(body, `${dir}/${f}`);
    };
    if (!receipt.files["balances.json"] && existsSync(join(dir, "balances.json"))) throw new DoorError("request-invalid", `there is a balances.json in ${dir} that its receipt, read.json, does not name. Read again`);
    return { receipt, movements: file("movements.json"), balances: receipt.files["balances.json"] ? file("balances.json") : [] };
}

/** A case's endpoints as they are read: one written env:NAME is the environment's NAME, read now (spec/adapter.md, the shared
    test), so that an address with a key in it is never kept in a case file. */
export function endpointsNow(endpoints: string[] | undefined, where: string): string[] | undefined {
    return endpoints?.map(e => !e.startsWith("env:") ? e : process.env[e.slice(4)] ?? (() => { throw new Error(`${where}: the environment has no ${e.slice(4)}, which the case names as an endpoint`); })());
}
/** An endpoint's host only: a full address may carry a key in its path or query. */
export const host = (url: string): string => { try { return new URL(url).host; } catch { return "(not a URL)"; } };
