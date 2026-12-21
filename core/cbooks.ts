/* cbooks: the front door to every reader (spec/adapter.md).

     cbooks adapters                                   the adapters installed, and what each reads
     cbooks read   --grant g.json [--material file] (--month 2026-12 | --from T --until T) [--first N --last N]
                   --endpoint URL [--endpoint URL] [--set name=value …] [--state DIR] [--fees] --out DIR
                                                      --fees: the network fees as well, in fees.csv, where they are paid in another coin
     cbooks check  --grant g.json [--material file] --endpoint URL [--set name=value …]
     cbooks watch  --grant g.json [--material file] --endpoint URL [--set name=value …] --state DIR
     cbooks books  --read DIR --out DIR [--names file] [--plan file] [--chart chart.json] [--unconfirmed]
                   [--currency USD [--round 2]]       a read's books for an accounting system: the ledger with names and
                                                      the plan, the journal, and bank statements (camt.053 and OFX)
     cbooks follow --sources follow.json --state DIR [--every 60 | --once]
                                                      keeps the public history reads replay up to date, until stopped
     cbooks request  --grant g.json [--material file] --endpoint URL [--set name=value …] --invoice ID --amount 1234.56 [--unit USDC] [--asset ID]
                     [--to "Customer"] [--due YYYY-MM-DD] [--name "Who is paid"] [--keys DIR] --out requests/
                                                      how one invoice is to be paid, for you and for the payer; signed, with --keys
     cbooks invoices --read DIR [--read DIR …] --requests requests/ [--names names.txt] --out DIR     which were paid, by what, and which not
     cbooks hold     --holder DIR --keys DIR [--name "Who holds"] --grant g.json [--material file] --endpoint URL … [--set name=value …]
     cbooks give     --holder DIR --grant ID --to "Who sees" --expires DATE [--month YYYY-MM | --from ISO --until ISO] [--account ID] [--asset ID …]
                     [--shows totals | --shows balances | --at-least 50000 | --never-below 50000]      less than every movement: what
                                                      moved, of each kind together; what was held before and after; or only that so
                                                      much was held, at the end or all along
     cbooks access   --holder DIR                     who may see what, and what has ended
     cbooks view     --holder DIR --keys DIR --access ID [--month YYYY-MM | --from ISO --until ISO] [--account ID] [--asset ID …] --out DIR
                                                      with a proof in it, where the network allows one (--no-proof leaves it out)
     cbooks withdraw --holder DIR --access ID [--why "…"]
     cbooks drop     --holder DIR --grant ID [--why "…"]
     cbooks log      --holder DIR [--view DIR]        everything that was held, given, seen, refused and ended, checked
     cbooks verify   --view DIR [--signer sha256:…] [--endpoint URL [--endpoint URL]] [--set name=value …] [--state DIR]
                                                      for whoever receives a view: is it whole, and is it what it says; and with
                                                      an endpoint, is it what the network says, where it carries a proof
     cbooks verify   --request FILE [--signer sha256:…]   for whoever is asked to pay: is it as it was signed, and by whom
     cbooks statement --grant g.json                  what the account signs, for a method that needs its statement
     cbooks conform case.json [--out DIR]             the shared test: every case read through this door

   Adapters are found in the library's own folders, in each --adapters DIR, and in CBOOKS_ADAPTERS (folders joined
   with ":"). The second --endpoint is the independent second source. --state DIR keeps the public history a read fetched,
   so that the next one fetches only what is new. --timeout MINUTES (60) ends a read that does not answer. Exit: 0 read
   and confirmed, 2 read with problems, 1 not read. */
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { TOO_LONG, add, called, outgrew, type CheckAnswer, type Proof, type Shows } from "./adapter.js";
import { BooksError, camt053, journalCsv, matchPlan, ofx, parseNames, parsePlan, statements } from "./books.js";
import { follow } from "./follow.js";
import { whileHeld } from "./lock.js";
import { Holder, HolderError, endedBecause, fileKeys, keysInside, newKeys, notInLog, readLog, type Entry } from "./holder.js";
import { DoorError, LIBRARY, confirm, endpointsNow, confirmLess, differences, findAdapters, prepare, readBack, receive, review, run, valid, writeRead, type Ask, type Installed, type Review, type Source } from "./door.js";
import { decimal, ledgerCsv, scaled, statementText, unread, type Grant, type Movement } from "./spec.js";
import { checkRequest, fileOf, forThePayer, invoicesCsv, matchRequests, signRequest, type PaymentRequest } from "./requests.js";
import { against, inWords, lowest, summaryOf, type Summary } from "./summary.js";
import { checkAgainst, checkView, type ProofFile, type View } from "./view.js";
import { aboutAFile, putWhole } from "./whole.js";

const { command, file, opt } = options();
const roots = [LIBRARY, ...(opt.adapters ?? []), ...(process.env.CBOOKS_ADAPTERS ?? "").split(":").filter(Boolean)];
const timeoutMs = Number(opt.timeout ?? 60) * 60_000;
if (!(timeoutMs > 0)) fail(`--timeout is a number of minutes, not ${opt.timeout}`);

function fail(message: string): never { console.error(message); process.exit(1); }
/** So many of something, in words. */
function many(n: number, what: string, more = `${what}s`): string { return `${n} ${n === 1 ? what : more}`; }
/** The command and its options. An option this command line does not have, or the command does not use, is refused: a
    mistyped --month would otherwise read the grant's whole period without a word. */
function options() {
    const text = { type: "string" } as const, list = { type: "string", multiple: true } as const, flag = { type: "boolean" } as const;
    const ask = ["grant", "material", "endpoint", "set", "state", "adapters", "timeout"];
    const uses: Record<string, string[]> = { adapters: ["adapters"], read: [...ask, "month", "from", "until", "first", "last", "out", "requests", "fees"], request: [...ask.filter(k => k !== "state"), "invoice", "amount", "unit", "asset", "to", "due", "name", "keys", "out"], invoices: ["read", "requests", "names", "out"], check: ask, watch: ask, conform: ["out", "adapters", "timeout"], statement: ["grant"],
        hold: ["holder", "keys", "name", "grant", "material", "endpoint", "set", "adapters"], give: ["holder", "grant", "to", "expires", "month", "from", "until", "account", "asset", "shows", "at-least", "never-below"],
        access: ["holder"], view: ["holder", "keys", "access", "month", "from", "until", "account", "asset", "out", "state", "requests", "no-proof", "adapters", "timeout"], withdraw: ["holder", "access", "why"],
        drop: ["holder", "grant", "why"], log: ["holder", "view"], verify: ["view", "request", "signer", "endpoint", "set", "state", "adapters", "timeout"],
        follow: ["sources", "state", "every", "once", "adapters"], books: ["read", "out", "requests", "names", "plan", "chart", "currency", "round", "unconfirmed"] };
    try {
        const { values, positionals: [command, file] } = parseArgs({ allowPositionals: true, options: { grant: text, material: text, month: text, from: text, until: text,
            first: text, last: text, endpoint: list, set: list, state: text, out: text, adapters: list, timeout: text, read: list, requests: text, invoice: text, amount: text, unit: text, due: text, names: text, plan: text, chart: text, currency: list, round: text, unconfirmed: flag, sources: text, every: text, once: flag,
            request: text, holder: text, keys: text, name: text, to: text, expires: text, account: text, asset: list, access: text, why: text, shows: text, "at-least": text, "never-below": text, view: text, signer: text, "no-proof": flag, fees: flag } });
        const stray = uses[command] && Object.keys(values).find(k => !uses[command].includes(k));
        if (stray) return fail(`${command} takes no --${stray}`);
        // an empty folder's name is this folder's: what a script left out would be read, or written, here
        const empty = Object.entries(values).find(([, v]) => [v].flat().some(x => typeof x === "string" && !x.trim()));
        if (empty) return fail(`--${empty[0]} says nothing`);
        return { command, file, opt: values };
    } catch (e) { return fail((e as Error).message); }
}
const need = (k: "grant" | "out" | "state" | "sources" | "requests" | "invoice" | "amount" | "holder" | "keys" | "access" | "view" | "to" | "expires") => opt[k] ?? fail(`missing --${k}`);
const textOf = (path: string): string => { try { return readFileSync(path, "utf8"); } catch (e) { return fail(`NOT DONE: ${aboutAFile(e, path) ?? (e as Error).message}`); } };
function json(path: string): unknown {
    try { return JSON.parse(textOf(path)); } catch (e) { return fail(`${path}: ${(e as Error).message}`); }
}

/** One folder a read wrote, or for `invoices` several. */
const reads = (): string[] => opt.read?.length ? opt.read : fail("missing --read");
/** The payment requests in a folder, each a file of its own. */
const requests = (): PaymentRequest[] => !opt.requests ? [] : readdirSync(opt.requests).filter(f => f.endsWith(".json")).sort().map(f => valid<PaymentRequest>("paymentRequest", json(join(opt.requests!, f)), f));

/** The period: a month (UTC), or --from and --until, or the grant's own. */
function period(): Ask["period"] {
    const { month, from, until } = opt;
    if (month) {
        if (from || until) fail("give --month, or --from and --until, not both");
        const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month) ?? fail(`--month is YYYY-MM, not ${month}`);
        const start = (months: number) => new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + months)).toISOString();
        return { from: start(0), until: start(1) };
    }
    return { from: from && time(from), until: until && time(until) };
}
const time = (t: string): string => Number.isNaN(Date.parse(t)) ? fail(`not a time: ${t}`) : new Date(t).toISOString().replace(".000Z", "Z");

/** --set name=value: the value as JSON where it parses (numbers, lists), else as text. */
function settings(): Record<string, unknown> {
    return Object.fromEntries((opt.set ?? []).map(kv => {
        const i = kv.indexOf("=");
        if (i < 1) fail(`--set takes name=value, not ${kv}`);
        const v = kv.slice(i + 1);
        try { return [kv.slice(0, i), JSON.parse(v)]; } catch { return [kv.slice(0, i), v]; }
    }));
}

function ask(action: Ask["action"]): Ask {
    const endpoints = opt.endpoint ?? [], { first, last } = opt;
    if (!endpoints.length) fail("give at least one --endpoint (a second is the independent second source)");
    if (endpoints.length > 2) fail("give at most two --endpoint: the one read from, and the second source");
    return {
        action, grant: json(need("grant")), material: opt.material ?? null,
        period: action === "read" ? period() : undefined, endpoints, settings: settings(), state: opt.state, references: requests().map(r => r.id),
        ...(opt.fees ? { fees: true } : {}), positions: first || last ? { ...(first ? { first } : {}), ...(last ? { last } : {}) } : undefined,
    };
}

/** One read or check, through every check of the door; a read's books written to `out`. */
async function once(a: Ask, adapters: Installed[], out?: string) {
    const { adapter, request, short } = prepare(a, adapters);
    const ran = await run(adapter, request, { timeoutMs, echo: true });
    const r = review(ran, request, adapter);
    if (a.action === "read") add(r.problems, short);
    if (out && a.action === "read") writeRead(out, request, adapter, r);
    return { adapter, r, check: ran.result.check as CheckAnswer };
}

try {
    if (command === "adapters") {
        for (const { dir, manifest: m } of findAdapters(roots)) {
            console.log(`${m.name} ${m.release}  (${m.family}, history ${m.history}; ${dir})`);
            for (const [method, x] of Object.entries(m.methods))
                console.log(`    ${method}: ${x.scope}, revocable ${x.revocable}${x.material ? ", material" : ""}${x.statement ? ", the account's signed statement" : ""}${x.family ? `, ${x.family}` : ""}${x.fees ? ", and the network fees (--fees)" : ""}`);
            console.log(`    networks: ${m.networks.join(", ")}`);
        }
    } else if (command === "statement") {
        console.log(statementText(valid<Grant>("grant", json(need("grant")), "the grant")));
    } else if (command === "read") {
        const { adapter, r } = await once(ask("read"), findAdapters(roots), need("out"));
        const counted = r.movements.filter(m => m.movement !== "opening").length;
        console.log(`${many(counted, "movement")} read by ${adapter.manifest.name}, covered ${r.covered.from} to ${r.covered.until}; books in ${opt.out}`);
        if (r.fees) console.log(`${many(r.fees.length, "network fee")}: listed in fees.csv, and in no books, which would need a price`);
        for (const n of r.notes) console.log(`note: ${n}`);
        for (const p of r.problems) console.log(`PROBLEM: ${p}`);
        process.exit(r.problems.length ? 2 : 0);
    } else if (command === "books") {
        process.exit(books(reads().length === 1 ? reads()[0] : fail("books are made of one read: give one --read"), need("out")));
    } else if (command === "request") {
        process.exit(await request(need("invoice"), need("amount"), need("out")));
    } else if (command === "invoices") {
        process.exit(invoices(reads(), need("out")));
    } else if (command === "check") {
        const { check: c } = await once(ask("check"), findAdapters(roots));
        console.log(`${c.live ? "live" : "NOT LIVE"}${c.until ? ` until ${c.until}` : ""}: ${c.how}`);
        process.exit(c.live ? 0 : 2);
    } else if (command === "watch") {
        need("state");
        // a watch runs from now until it is stopped (or the grant ends): its period is what it may watch
        const { adapter, request } = prepare({ ...ask("watch"), period: { from: new Date().toISOString(), until: "9999-12-31T23:59:59Z" } }, findAdapters(roots));
        const stop = new AbortController();
        process.on("SIGINT", () => stop.abort());
        review(await run(adapter, request, { echo: true, signal: stop.signal }), request, adapter);
        console.log(`watch ended; journals in ${opt.state}`);
    } else if (command === "follow") {
        const { sources } = valid<{ sources: Source[] }>("follow", json(need("sources")), opt.sources!), every = Number(opt.every ?? 60), stop = new AbortController();
        if (!(every >= 1)) fail(`--every is a number of seconds, 1 or more, not ${opt.every}`);
        if (opt.every && opt.once) fail("give --every or --once, not both");
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
        const standings = await follow(sources, findAdapters(roots), { state: need("state"), everyMs: every * 1000, once: opt.once, signal: stop.signal, say: line => console.log(`${new Date().toISOString().slice(0, 19)}Z ${line}`) });
        process.exit(standings.some(s => s.failed) ? 1 : 0);
    } else if (["hold", "give", "access", "view", "withdraw", "drop", "log"].includes(command)) {
        process.exit(await holding(need("holder")));
    } else if (command === "verify") {
        process.exit(opt.request ? verifyRequest(opt.request) : await verify(need("view")));
    } else if (command === "conform") {
        process.exit(await conform(file ?? fail("cbooks conform <case.json>"), opt.out));
    } else fail("cbooks adapters | read | check | watch | follow | request | invoices | books | hold | give | access | view | withdraw | drop | log | verify | statement | conform  (see the top of core/cbooks.ts)");
} catch (e) {
    if (e instanceof DoorError) fail(`NOT READ (${e.code}): ${e.message}`);
    if (e instanceof BooksError) fail(`NOT MADE: ${e.message}`);
    if (e instanceof HolderError) fail(`NOT DONE: ${e.message}`);
    const file = aboutAFile(e);
    if (file) fail(`NOT DONE: ${file}`);
    if (outgrew(e)) fail(`NOT DONE: ${TOO_LONG}`);
    throw e;
}

/** How one invoice is to be paid: the request, kept by whoever is paid, and the words to send the payer. */
async function request(id: string, amount: string, out: string): Promise<number> {
    const grant = valid<Grant>("grant", json(need("grant")), "the grant"), endpoints = opt.endpoint ?? [], asset = opt.asset?.[0] ?? (grant.assets?.length === 1 ? grant.assets[0] : fail("name the asset to be paid in with --asset: the grant names several, or none"));
    if ((opt.asset?.length ?? 1) !== 1) fail("an invoice is paid in one asset: give one --asset");
    if (!endpoints.length) fail("give an --endpoint");
    if (opt.due && !/^\d{4}-\d{2}-\d{2}$/.test(opt.due)) fail(`--due is YYYY-MM-DD, not ${opt.due}`);
    if (!(Number(amount) > 0)) fail(`--amount is a number above zero, not ${amount}`);
    if (opt.keys && keysInside(out, opt.keys)) fail("keep the keys outside the folder of requests: it is a folder to send from");
    const file = join(out, fileOf(id)), unused = () => { if (existsSync(file)) fail(`there is a request ${id} already: ${file}. A number is used once, as two payments of one could not be told apart`); };
    unused();
    const paid = await receive({ grant, material: opt.material ?? null, asset, reference: id, amount, endpoints, settings: settings() }, findAdapters(roots), { timeoutMs, echo: true });
    const asked: PaymentRequest = { version: "payment-request/0", id, grant: grant.id, account: grant.account!, asset, amount, ...(opt.unit ? { unit: opt.unit } : {}), ...(opt.to ? { payer: opt.to } : {}), ...(opt.name ? { payee: opt.name } : {}), ...(opt.due ? { due: opt.due } : {}),
        issued_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), ...paid };
    const signed = opt.keys ? signRequest(asked, join(opt.keys, "sign")) : undefined, r = valid<PaymentRequest>("paymentRequest", signed?.request ?? asked, "the payment request");
    mkdirSync(out, { recursive: true, mode: 0o700 });
    const words = forThePayer(r);
    // the words first: the number is used once the request itself is there, and then both are
    await whileHeld(join(out, ".lock"), () => { unused(); putWhole(file.replace(/json$/, "txt"), words); putWhole(file, JSON.stringify(r, null, 2) + "\n"); });
    console.log(`${words}\nkept in ${file}; for the payer: ${signed ? "that file, and " : ""}${file.replace(/json$/, "txt")}`);
    if (signed) console.log(`signed with the key ${signed.signer}: tell whoever pays you, once, and never beside an invoice`);
    return 0;
}

/** Payments that were in blocks the network could still undo when they were read: nothing is to rest on them until they are read again. */
function undoable(r: { covered: { final?: string } }, movements: Movement[]): string[] {
    const n = r.covered.final ? movements.filter(m => Date.parse(m.time_utc) > Date.parse(r.covered.final!)).length : 0;
    return n ? [`${n} of its movements ${n === 1 ? "was" : "were"} in blocks the network could still undo: read it again`] : [];
}

/** How every invoice stands, from any number of reads: one paid over two months is paid. */
function invoices(from: string[], out: string): number {
    const seen = new Set<string>(), movements: Movement[] = [], problems: string[] = [], names = opt.names ? parseNames(textOf(opt.names)) : new Map<string, string>();
    let until = "";
    for (const dir of from) {
        const { receipt, movements: read } = readBack(dir);
        add(problems, [...receipt.problems, ...undoable(receipt, read)].map(p => `the read in ${dir}: ${p}`));
        if (receipt.covered.until > until) until = receipt.covered.until;
        // two reads may overlap: a movement in both is one
        const here = new Map<string, number>();
        for (const m of read) {
            const key = [m.account, m.asset, ...(m.transaction ? [m.transaction] : [m.block, m.time_utc]), m.movement, m.amount, m.via ?? ""].join(" "), n = (here.get(key) ?? 0) + 1;
            here.set(key, n);
            if (!seen.has(`${key} ${n}`)) { seen.add(`${key} ${n}`); movements.push(m); }
        }
    }
    const asked = requests(), r = matchRequests(movements.sort((x, y) => Date.parse(x.time_utc) - Date.parse(y.time_utc)), asked.length ? asked : fail(`no requests in ${need("requests")}`), until, names);
    mkdirSync(out, { recursive: true, mode: 0o700 });
    putWhole(join(out, "invoices.csv"), invoicesCsv(r.standing));
    for (const s of r.standing) console.log(`${s.request.id}  ${s.status.toUpperCase()}  ${s.received} of ${s.request.amount}${s.request.payer ? `, ${s.request.payer}` : ""}${s.request.due ? `, due ${s.request.due}` : ""}${s.payments.length ? `; known by ${[...new Set(s.payments.map(p => p.how))].join(" and ")}` : ""}`);
    for (const g of r.guesses) console.log(`A GUESS: ${g}`);
    for (const p of [...problems, ...r.problems]) console.log(`PROBLEM: ${p}`);
    console.log(`as of ${until}; invoices.csv in ${out}`);
    return problems.length || r.problems.length ? 2 : 0;
}

/** What an access or a view shows, where it is less than every movement. */
function only({ shows }: { shows?: Shows }): string { return !shows ? "" : typeof shows === "string" ? `only the ${shows} of ` : "at_least" in shows ? `only that at least ${shows.at_least} is held in ` : `only that never less than ${shows.never_below} is held in `; }

/** What a holder does (core/holder.ts): each command one of its steps, said back in a line. */
async function holding(dir: string): Promise<number> {
    const { from, until } = period() ?? {}, scope = { ...(from ? { from } : {}), ...(until ? { until } : {}), ...(opt.account ? { account: opt.account } : {}), ...(opt.asset ? { assets: opt.asset } : {}) };
    if (opt.keys && keysInside(dir, opt.keys)) fail("keep the keys outside the holder's folder: a copy of it would otherwise carry what opens it");
    if (command === "hold") {
        const fresh = !existsSync(join(dir, "log.jsonl")), keys = fresh ? newKeys(need("keys")) : fileKeys(need("keys"));
        if (!fresh && opt.name && opt.name !== readLog(dir).head.name) fail(`the holder has its name already: ${readLog(dir).head.name}`);
        const grant = valid<Grant>("grant", json(need("grant")), "the grant"), holder = fresh ? await Holder.create(dir, opt.name ?? fail("a new holder needs a --name: it is on every view"), keys) : Holder.open(dir);
        await holder.hold(grant, { material: opt.material ?? null, endpoints: opt.endpoint ?? [], settings: settings() }, keys, findAdapters(roots));
        console.log(`${holder.name} holds ${grant.id}. Keep ${opt.keys} safe and apart: without it nothing held here opens.\nIts views are sealed with the key ${holder.head.signer}: tell whoever receives them, once.`);
        return 0;
    }
    const holder = Holder.open(dir), { grants, given } = holder.standing();
    /** An id, or the beginning of only one */
    // by its whole id, or the first six characters of it and more: one typed by mistake is nobody's, and not that of the one that begins so
    const id = (what: string, text: string, all: Iterable<string>) => {
        const list = [...all], bare = (x: string) => x.replace(/^urn:uuid:/, ""), found = text.length < 6 ? [] : list.filter(x => bare(x).startsWith(text));
        return list.find(x => x === text || bare(x) === text) ?? (found.length === 1 ? found[0] : fail(found.length ? `${text} begins ${found.length} ids: give more of it` : `no ${what} ${text} here`));
    };
    if (command === "give") {
        if ([opt.shows, opt["at-least"], opt["never-below"]].filter(x => x !== undefined).length > 1) fail("one of --shows, --at-least and --never-below, not more");
        if (opt.shows && !["totals", "balances", "movements"].includes(opt.shows)) fail(`--shows takes totals or balances, not ${opt.shows}`);
        const shows = opt["at-least"] ? { at_least: opt["at-least"] } : opt["never-below"] ? { never_below: opt["never-below"] } : opt.shows === "totals" || opt.shows === "balances" ? opt.shows : undefined;
        const a = await holder.give({ ...scope, ...(shows ? { shows } : {}), grant: id("grant", need("grant"), grants.keys()), to: need("to"), expires: time(need("expires")) });
        console.log(`${a.id}\n${a.to} may see ${only(a)}${a.account ?? "every account"}, ${a.assets?.join(", ") ?? "every asset"}, ${a.from} to ${a.until ?? "now and on"}, until ${a.expires}`);
    } else if (command === "withdraw") {
        const access = id("access", need("access"), given.keys()), { views, access: a } = given.get(access)!;
        await holder.withdraw(access, opt.why);
        console.log(`${a.to} sees nothing more.${views ? ` ${many(views, "view")} already given cannot be taken back.` : ""}`);
    } else if (command === "drop") {
        const grant = id("grant", need("grant"), grants.keys()), { revocable } = grants.get(grant)!.grant;
        await holder.drop(grant, opt.why);
        console.log(`dropped, with what opens it, and every access under it. ${{ network: "The owner can also remove this reader on the network.", forward: "What was readable stays readable to any other copy of the key.", none: "Any other copy of the key still reads: nothing on the network stops it." }[revocable]}`);
    } else if (command === "access") {
        console.log(`${holder.name}; its views are sealed with the key ${holder.head.signer}`);
        for (const { grant, dropped, since, endpoints } of grants.values()) {
            console.log(`${grant.id}  ${grant.method}, ${grant.account ?? grant.assets!.join(", ")}, held since ${since}${dropped ? `, DROPPED ${dropped}` : `, read from ${endpoints.join(" and ")}`}`);
            for (const g of [...given.values()].filter(g => g.access.grant === grant.id)) {
                const a = g.access, over = endedBecause(g, new Date());
                console.log(`    ${a.id}  ${a.to}: ${only(a)}${a.account && a.account !== grant.account ? `${a.account}, ` : ""}${a.assets?.join(", ") ?? "every asset"}, ${a.from} to ${a.until ?? "now and on"}; ${over ? `OVER, ${over}` : `until ${a.expires}`}; ${g.views} view${g.views === 1 ? "" : "s"}`);
            }
        }
    } else if (command === "view") {
        // stopped by hand, it still takes away the key it had opened for the reader, and says in the log that no view was made
        const stop = new AbortController();
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
        const made = await holder.view({ ...scope, access: id("access", need("access"), given.keys()) }, fileKeys(need("keys")), findAdapters(roots), need("out"), { timeoutMs, echo: true, state: opt.state, references: requests().map(r => r.id), prove: !opt["no-proof"], signal: stop.signal });
        console.log(`${made.lines ? `${made.view.for} is shown ${only(made.view)}${made.lines.length === 1 ? "one account in one asset" : `${made.lines.length} accounts and assets`}` : `${many(made.movements, "movement")} for ${made.view.for}`}, ${made.view.from} to ${made.view.until}; sealed in ${opt.out}, entry ${made.view.log!.entry} of the log`);
        for (const l of made.lines ?? []) for (const w of inWords(l, made.view)) console.log(`    ${w}`);
        console.log(made.proven ? `it carries a proof: ${made.view.for} can check it against the network, without a key (cbooks verify --view … --endpoint …)` : `it carries no proof: ${made.view.for} has your seal to go by`);
        for (const n of made.notes) console.log(`note: ${n}`);
        for (const p of made.problems) console.log(`PROBLEM: ${p}`);
        return made.problems.length ? 2 : 0;
    } else {
        const { head, entries, last } = readLog(dir), to = (a: string) => given.get(a)!.access.to;
        const said = (e: Entry): string => { switch (e.did) {
            case "held": return `held ${e.grant.id} (${e.grant.method})`;
            case "dropped": return `dropped ${e.grant}${e.why ? `: ${e.why}` : ""}`;
            case "given": return `gave ${e.access.to} access ${e.access.id}, until ${e.access.expires}`;
            case "withdrawn": return `withdrew ${to(e.access)}'s access ${e.access}${e.why ? `: ${e.why}` : ""}`;
            case "viewed": return `made ${to(e.access)} the view ${e.view}: ${"summary" in e ? "a summary" : many(e.movements, "movement")}, ${e.from} to ${e.until}`;
            case "refused": return `REFUSED ${to(e.access)}: ${e.why}`;
        } };
        for (const e of entries) console.log(`${e.n}  ${e.at}  ${said(e)}`);
        console.log(`${many(entries.length, "entry", "entries")} of ${head.name}, each following the one before; the last is ${last}`);
        if (opt.view) {
            const view = valid<View>("view", json(join(opt.view, "view.json")), "the view"), why = notInLog(dir, view);
            if (why) fail(`THE LOG DOES NOT HOLD THIS VIEW: ${why}`);
            console.log(`it holds the view ${view.id}, at entry ${view.log!.entry}`);
        }
    }
    return 0;
}

/** For whoever receives a view: every check that needs nothing but the view, and then, given an endpoint, the network itself. */
async function verify(dir: string): Promise<number> {
    const { view, signer, checks, problems } = await checkView(dir, opt.signer), sound = checks.every(c => c.ok), say = (all: typeof checks) => all.forEach(c => console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.what}${c.why ? `: ${c.why}` : ""}`));
    if (view) console.log(`a view for ${view.for}, by ${view.holder}: ${only(view)}${view.account ?? "every account"}, ${view.assets?.join(", ") ?? "every asset"}, ${view.from} to ${view.until}`);
    say(checks);
    if (view?.shows && sound) { const s = json(join(dir, "summary.json")) as Summary; for (const l of s.lines) for (const w of inWords(l, s.covered)) console.log(`it says: ${w}`); }
    // only what is whole is worth setting beside the network
    const against = sound && opt.endpoint?.length ? await checkAgainst(dir, view!, opt.endpoint, findAdapters(roots), { timeoutMs, echo: true, state: opt.state, settings: settings() }) : undefined, all = sound && (against?.checks ?? []).every(c => c.ok);
    if (against) console.log(`read again by the proof it carries, of a read with ${(json(join(dir, "proof.json")) as ProofFile).method}`);
    say(against?.checks ?? []);
    const open = against?.unproven ?? [];
    for (const p of open) console.log(`NOT PROVEN: ${p}`);
    for (const p of [...problems, ...(against?.problems ?? [])]) console.log(`PROBLEM: ${p}`);
    for (const n of against?.notes ?? []) console.log(`note: ${n}`);
    if (sound && !opt.signer) console.log(`NOT YET CHECKED: whose seal this is. Anyone can seal a folder with a key of their own. It was sealed with the key ${signer}: ask its holder, some other way than beside the view, whether that is theirs (--signer checks it).`);
    console.log(!all ? "DO NOT RELY ON IT" : open.length ? "It is whole, and nothing in it is against what the network says; but not all of it is proven." : against?.problems.length ? "It is whole, and nothing in it is against what the network says; but read again, the network is not sure of all of it: see the problems above." : against ? "It is whole, and it is what the network says: read again here, without a key. Who owns the account, and what a payment was for, no network says."
        : `It is whole${opt.signer ? ", and what it says it is" : ""}. Whether its holder read the network truly ${existsSync(join(dir, "proof.json")) ? "can be checked here too: it carries a proof, and takes an --endpoint of your own" : "is checked by reading it again, or by another holder's view"}.`);
    return !all ? 1 : !opt.signer || open.length || problems.length || against?.problems.length ? 2 : 0;
}

/** For whoever is asked to pay. Where it is to be paid is shown only once the key is one the payer named. */
function verifyRequest(path: string): number {
    const text = textOf(path), r = valid<PaymentRequest>("paymentRequest", json(path), path), { signer, checks } = checkRequest(text, r, opt.signer), sound = checks.every(c => c.ok);
    for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.what}${c.why ? `: ${c.why}` : ""}`);
    if (!sound) { console.log("DO NOT PAY IT"); return 1; }
    console.log(opt.signer ? `\n${forThePayer({ ...r, signature: undefined })}` : `It was signed with the key ${signer}. Anyone can sign with a key of their own: before you pay, ask whoever it is from, some other way than beside the invoice, whether that is theirs (--signer checks it, and shows where to pay).`);
    return opt.signer ? 0 : 2;
}

/** A read's books for an accounting system (core/books.ts), from the folder the read wrote. The files are made before any
    is written: a refusal leaves none behind. */
function books(from: string, out: string): number {
    const { receipt, ...read } = readBack(from);
    const names = opt.names ? parseNames(textOf(opt.names)) : new Map<string, string>(), asked = requests();
    // invoices first; what is left of the payments is the plan's to explain, where there is one
    const billed = asked.length ? matchRequests(read.movements, asked, receipt.covered.until, names) : undefined;
    const { movements, problems } = matchPlan(billed?.movements ?? read.movements, names, opt.plan ? parsePlan(textOf(opt.plan)) : undefined);
    if (billed) add(problems, billed.problems.filter(p => !opt.plan || !p.startsWith("NO INVOICE")));
    const { currency, unconfirmed } = opt, round = opt.round === undefined ? undefined : Number(opt.round);
    if (round !== undefined && !(Number.isInteger(round) && round >= 0 && round <= 5)) fail(`--round is a number of decimal places, 0 to 5, not ${opt.round}`);
    if (round !== undefined && !currency) fail("--round is for bank statements: give --currency as well");
    const files: Record<string, string> = { "ledger.csv": ledgerCsv(movements), "journal.csv": journalCsv(movements, { chart: opt.chart ? json(opt.chart) as Record<string, string> : undefined, unconfirmed }) };
    if (currency) {
        // one for the one token, or each by its asset: eip155:1/erc20:0x…=USD
        const each = currency.map(c => c.lastIndexOf("=") < 0 ? [c] : [c.slice(0, c.lastIndexOf("=")), c.slice(c.lastIndexOf("=") + 1)]), one = each.length === 1 && each[0].length === 1;
        if (!one && each.some(c => c.length === 1)) fail("--currency is one currency, or one for each token, as <asset>=USD");
        const list = statements(movements, read.balances, receipt.covered, { currency: one ? currency[0] : Object.fromEntries(each), round, unconfirmed }), meta = { covered: receipt.covered, madeAt: receipt.read_at };
        files["statement.camt053.xml"] = camt053(list, meta);
        files["statement.ofx"] = ofx(list, meta);
    }
    mkdirSync(out, { recursive: true, mode: 0o700 });
    for (const [name, body] of Object.entries(files)) putWhole(join(out, name), body);
    console.log(`${many(movements.length, "movement")}: ${Object.keys(files).join(", ")} in ${out}`);
    for (const g of billed?.guesses ?? []) console.log(`A GUESS: ${g}`);
    for (const m of movements.filter(unread)) problems.push(`WITHOUT AN AMOUNT in the journal, as it could not be read: ${m.movement} at ${m.time_utc}${m.party ? `, ${m.party}` : ""}`);
    const all = [...[...receipt.problems, ...undoable(receipt, movements)].map(p => `the read: ${p}`), ...problems];
    for (const p of all) console.log(`PROBLEM: ${p}`);
    return all.length ? 2 : 0;
}

type Read = Ask & { period: { from: string; until: string } };
function askAgain(a: Read, r: Review, proof: Proof) { const g = a.grant as Grant; return { method: g.method, grant: g.id, account: g.account!, assets: g.assets, period: { from: a.period.from, until: r.covered.until }, proof, settings: a.settings, endpoints: a.endpoints, state: a.state }; }
/** A proof with one of its values changed by a little: `n` of them, from one end to the other. */
function* changed(whole: Proof, n: number): Generator<{ at: string; proof: Proof }> {
    const places: string[][] = [], walk = (v: unknown, at: string[]) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...at, k]); else if (typeof v === "string" || typeof v === "number") places.push(at); };
    walk(whole, []);
    if (!places.length) return;                                 // it shows nothing that does not show itself
    for (const at of new Set(Array.from({ length: n }, (_, i) => places[Math.floor((i * (places.length - 1)) / Math.max(1, n - 1))]))) {
        const proof = structuredClone(whole) as Record<string, unknown>, last = at.at(-1)!, inside = at.slice(0, -1).reduce((x, k) => x[k] as Record<string, unknown>, proof), was = String(inside[last]), half = was.length >> 1;
        const now = was.slice(0, half) + (was[half] === "1" ? "2" : "1") + was.slice(half + 1);
        inside[last] = typeof inside[last] === "number" ? Number(now) : now;
        yield { at: at.join("."), proof };
    }
}

/** What any proof must do (spec/proof.md): read the same books again with no key, and, changed anywhere, never read others as if
    they were the network's. Returns what it does not do. */
async function proofHolds(a: Read, r: Review, adapter: Installed): Promise<string[]> {
    const again = (proof: Proof) => confirm(askAgain(a, r, proof), [adapter], { timeoutMs, echo: true });
    if (!r.proof) return [`it made no proof: ${r.notes.join("; ") || "and does not say why"}`];
    const found = await again(r.proof), apart = Object.values(differences(r, found)).flat();
    if (apart.length || found.problems.length) return [`read again by its proof it is not the same: ${[...apart, ...found.problems].join("; ")}`];
    const bad: string[] = []; let tried = 0;
    for (const { at, proof } of changed(r.proof, 6)) {
        // refused, or not opened, or the same books after all: anything but other books, passed as the network's
        const x = await again(proof).catch(() => undefined), d = x && differences(r, x), others = d ? [...d.wrong, ...d.hidden, ...d.balances] : [];
        if (others.length && !x!.problems.length) bad.push(`its proof changed at ${at} reads other books: ${others[0]}`);
        tried++;
    }
    console.log(`      read again by its proof, with no key: the same; and ${many(tried, "change")} to the proof`);
    return bad;
}
/** The same of every way a method can show less (spec/summary.md), and that no proof shows more held than was. */
async function lessHolds(a: Read, r: Review, adapter: Installed): Promise<string[]> {
    const one = r.balances.length === 1, bad: string[] = [], tried: string[] = [];
    for (const kind of adapter.manifest.methods[(a.grant as Grant).method].proves!) {
        const floor = kind === "at_least" || kind === "never_below", faults = bad.length;
        if (kind === "movements" || (floor && !one)) continue;
        // of an amount held, the most that is true: what was held at the end, or the least that ever was
        const held = !floor ? "" : kind === "at_least" ? r.balances[0].closing : lowest(r), asked = (x: string) => ({ [kind]: x }) as Shows, shows = floor ? asked(held) : kind, want = summaryOf(r, shows), say = called(shows);
        const { r: { proof, notes } } = await once({ ...a, prove: shows }, [adapter]), again = (proof: Proof, shows_ = shows) => confirmLess({ ...askAgain(a, r, proof), shows: shows_ }, [adapter], { timeoutMs, echo: true });
        if (!proof) { bad.push(`it made no proof of ${say}: ${notes.join("; ")}`); continue; }
        const d = against(want, (await again(proof)).lines);
        if (d.wrong.length || d.unproven.length) { bad.push(`its proof of ${say} does not show the same: ${[...d.wrong, ...d.unproven.map(x => `not shown: ${x}`)].join("; ")}`); continue; }
        for (const x of changed(proof, 3)) { const lines = await again(x.proof).then(y => y.lines, () => []), { wrong } = against(want, lines); if (wrong.length) bad.push(`its proof of ${say}, changed at ${x.at}, shows something else: ${wrong[0]}`); }
        if (floor) {
            const { scale, of } = scaled([held]), more = decimal(of(held) + 1n, scale);
            if ((await again(proof, asked(more)).then(y => y.lines, () => [])).some(l => l.at_least ?? l.never_below)) bad.push(`a proof of ${say} ${held} shows ${more}`);
            if ((await once({ ...a, prove: asked(more) }, [adapter])).r.proof) bad.push(`it made a proof of ${say} ${more}, and it was ${held}`);
        }
        if (bad.length === faults) tried.push(say);
    }
    if (tried.length) console.log(`      and shown less of it, with no key: ${tried.join(", ")}; each the same, and changed`);
    return bad;
}

/** The shared test (spec/adapter.md): every case through this door, then its expectations. */
async function conform(file: string, out?: string): Promise<number> {
    const cases = valid<{ adapter: string; cases: { name: string; request: Ask & { period: { from: string; until: string } }; expect: Record<string, unknown> }[] }>(
        "case", json(file), file);
    const adapters = findAdapters(roots);
    const adapter = adapters.find(a => a.manifest.name === cases.adapter) ?? fail(`no adapter named ${cases.adapter}`), less = new Set<string>();
    let failed = 0;
    for (const [i, c] of cases.cases.entries()) {
        const verdict = (ok: boolean, detail: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}${ok ? "" : `: ${detail}`}`); if (!ok) failed++; };
        const e = c.expect;
        try {
            // an endpoint written env:NAME is the environment's NAME, read now: an address with a key in it is never kept in a case file
            const endpoints = endpointsNow(c.request.endpoints, c.name);
            const { r, check } = await once({ ...c.request, ...(endpoints ? { endpoints } : {}), prove: "movements" }, [adapter], out ? join(out, String(i + 1)) : undefined);
            if (e.error) { verdict(false, `expected ${e.error}, but it was read`); continue; }
            if (c.request.action === "check") { verdict(check.live === e.live, `live ${check.live}, expected ${e.live}: ${check.how}`); continue; }
            const got = r.movements.filter(m => m.movement !== "opening").map(m => [m.movement, m.amount]);
            const want = e.movements as [string, string][] | undefined;
            const wrong: string[] = [];
            if (want && JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`movements ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
            if (e.closing !== undefined) {
                const closings = r.balances.map(b => b.closing);
                if (closings.length !== 1 || closings[0] !== e.closing) wrong.push(`closing ${closings.join(", ") || "(none reported)"}, expected ${e.closing}`);
            }
            if (e.balances !== undefined && r.balances.length !== e.balances) wrong.push(`${many(r.balances.length, "balance")} stated, expected ${e.balances}`);
            const refs = r.movements.filter(m => m.movement !== "opening").map(m => m.reference ?? "");
            if (e.parties !== undefined && JSON.stringify(r.movements.map(m => m.party)) !== JSON.stringify(e.parties)) wrong.push(`parties ${JSON.stringify(r.movements.map(m => m.party))}, expected ${JSON.stringify(e.parties)}`);
            if (e.fees !== undefined && JSON.stringify(r.fees?.map(f => f.amount)) !== JSON.stringify(e.fees)) wrong.push(`fees ${JSON.stringify(r.fees?.map(f => f.amount))}, expected ${JSON.stringify(e.fees)}`);
            if (e.references !== undefined && JSON.stringify(refs) !== JSON.stringify(e.references)) wrong.push(`references ${JSON.stringify(refs)}, expected ${JSON.stringify(e.references)}`);
            const problems = (e.problems as number | undefined) ?? 0;
            if (r.problems.length !== problems) wrong.push(`${many(r.problems.length, "problem")}, expected ${problems}: ${r.problems.join("; ")}`);
            const g = c.request.grant as Grant;
            if (c.request.action === "read" && g.account && adapter.manifest.methods[g.method].proves && !problems && !wrong.length) {
                wrong.push(...await proofHolds(c.request, r, adapter));
                // of each method once; and of every case, where the network is this machine's own
                if ((!less.has(g.method) || c.request.endpoints.every(e => /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(e))) && !wrong.length) { less.add(g.method); wrong.push(...await lessHolds(c.request, r, adapter)); }
            }
            verdict(!wrong.length, wrong.join("; "));
        } catch (x) {
            const code = x instanceof DoorError ? x.code : "internal";
            if (e.error) verdict(code === e.error, `expected ${e.error}, got ${code}: ${(x as Error).message}`);
            else verdict(false, `${code}: ${(x as Error).message}`);
        }
    }
    // the cases an adapter must bring (spec/adapter.md, the shared test)
    const methods = new Set(cases.cases.map(c => (c.request.grant as { method: string }).method));
    const missing: string[] = [];
    const month = cases.cases.some(c => { const m = c.expect.movements as [string, string][] | undefined; return m?.some(x => x[1].startsWith("-")) && m.some(x => !x[1].startsWith("-")); });
    if (!month) missing.push("a month with money in and money out");
    for (const method of methods) {
        const x = adapter.manifest.methods[method];
        const of = cases.cases.filter(c => (c.request.grant as { method: string }).method === method);
        if (x?.material && !of.some(c => c.expect.error === "material-refused")) missing.push(`${method}: a read with material that is not the grant's`);
        if (x?.revocable === "network" && !of.some(c => c.expect.error === "access-refused")) missing.push(`${method}: a read after access was removed`);
        if (x?.revocable === "forward" && !of.some(c => Array.isArray(c.expect.movements) && (c.expect.movements as unknown[]).length === 0))
            missing.push(`${method}: a read of what came after access was removed, finding none of it`);
    }
    for (const m of missing) console.log(`FAIL  missing case: ${m}`);
    console.log(`${cases.cases.length - failed} of ${cases.cases.length} cases passed${missing.length ? `; ${many(missing.length, "required case")} missing` : ""}`);
    return failed || missing.length ? 1 : 0;
}
