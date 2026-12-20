/* A fake adapter for the front door's own test: it answers each request as `settings.mode` says, well or badly, so
   that every check of the door can be shown to catch what it should. It reads no network. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdapterError, serve, type ReadAnswer, type ReadRequest, type Shows } from "../../adapter.js";
import { checkReads, type Movement, type Read } from "../../spec.js";
import { summaryOf } from "../../summary.js";

const ACCOUNT = "eip155:31337:0x00000000000000000000000000000000000000a1", ASSET = "eip155:31337/erc7984:0x00000000000000000000000000000000000000c1";
const r = (what: string, amount: string, source: string): Read => ({ what, how: "made up for the test", amount, source });
function movement(req: ReadRequest, at: string, amount: string, reads: Read[], over: Partial<Movement> = {}): Movement {
    return { version: "movement/2", network: "eip155:31337", rail: "fake", family: req.grant.family, account: req.grant.account ?? ACCOUNT, asset: ASSET,
        time_utc: at, block: "1", transaction: "0x01", movement: amount.startsWith("-") ? "paid" : "received", visibility: "private",
        party: "Bob", amount, balance_after: "-", matched: "-", grant: req.grant.id, reads, checks: checkReads(reads), ...over };
}

async function read(req: ReadRequest): Promise<ReadAnswer> {
    const mode = req.settings.mode as string;
    const day = (d: number) => new Date(Date.parse(req.period.from) + d * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const a = movement(req, day(1), "100.000000", [r("transfer", "100.000000", "a"), r("balance step", "100.000000", "b")]);
    const b = movement(req, day(2), "-30.000000", [r("transfer", "-30.000000", "a"), r("balance step", "-30.000000", "b")]);
    const answer = { movements: [a, b], balances: [{ account: a.account, asset: ASSET, opening: "0", closing: "70.000000" }], covered: { ...req.period } };
    switch (mode) {
        case "good": return answer;
        case "fees": return { ...answer, ...(req.fees ? { fees: [{ time_utc: day(1), transaction: a.transaction, asset: "eip155:31337/slip44:60", amount: "0.000021" }] } : {}) };
        // each account and asset the grant allows, 100 in and 30 out of each; the notes name what was read
        case "ledger": {
            const accounts = req.grant.account ? [req.grant.account] : [ACCOUNT, ACCOUNT.replace(/a1$/, "b2")], assets = req.grant.assets ?? [ASSET];
            const all = accounts.flatMap(account => assets.map(asset => ({ account, asset })));
            return { movements: [a, b].flatMap(m => all.map(x => ({ ...m, ...x }))), balances: all.map(x => ({ ...answer.balances[0], ...x })), covered: { ...req.period }, notes: all.map(x => `read ${x.account} in ${x.asset}`) };
        }
        // 40 to each invoice's own address it is told of, and one payment that says nothing
        case "invoices": {
            const own = (req.references ?? []).map((ref, i) => movement(req, day(3 + i), "40.000000", [r("transfer", "40.000000", "a"), r("balance step", "40.000000", "b")], { reference: ref, via: `${ACCOUNT.slice(0, -2)}${10 + i}`, transaction: `0x${req.period.from.slice(5, 7)}${i}` }));
            return { movements: [a, ...own], covered: { ...req.period } };
        }
        // what it was asked, said back
        case "asked": return { ...answer, notes: [`positions ${JSON.stringify(req.positions ?? "none")}, invoices ${JSON.stringify(req.references ?? "none")}, ${req.material ? "a key" : "no key"}, ${req.endpoints.length} to ask, ${req.state ? "a folder" : "no folder"}`] };
        case "opening": return { ...answer, movements: [{ ...a, movement: "opening", time_utc: req.period.from, amount: "5.000000", checks: "opening balance", reads: [r("balance", "5.000000", "a")] }, a, b], balances: [{ ...answer.balances[0], opening: "5.000000", closing: "75.000000" }] };
        // a network whose payments have no transaction to name
        case "unnamed": return { ...answer, movements: [{ ...a, transaction: "" }], balances: [] };
        // two payments alike in one transaction
        case "twins": return { ...answer, movements: [a, a], balances: [] };
        // a month in which nothing moved
        case "nothing": return { ...answer, movements: [], balances: [{ ...answer.balances[0], closing: "0" }] };
        // nothing of it final yet
        case "none-final": return { ...answer, covered: { ...req.period, final: req.period.from } };
        case "noise": console.log("a library writing to standard output"); return answer;
        case "one-read": return { ...answer, movements: [a, movement(req, day(2), "-30.000000", [r("balance step", "-30.000000", "b")], { checks: "ONE READ ONLY: the network shows only the balance" })] };
        case "bare-one-read": return { ...answer, movements: [a, { ...b, reads: [b.reads[0]], checks: "ONE READ ONLY" }] };
        case "wrong-checks": return { ...answer, movements: [a, { ...b, reads: [r("transfer", "-30.000000", "a"), r("balance step", "-30.000000", "a")], checks: "two reads agree" }] };
        case "disagree": return { ...answer, movements: [a, movement(req, day(2), "-30.000000", [r("transfer", "-30.000000", "a"), r("balance step", "-31.000000", "b")])],
            balances: [{ ...answer.balances[0], closing: "70.000000" }] };
        case "outside-period": return { ...answer, movements: [a, { ...b, time_utc: day(-1) }] };
        case "wrong-grant": return { ...answer, movements: [a, { ...b, grant: "urn:uuid:another" }] };
        case "other-account": return { ...answer, movements: [a, { ...b, account: "eip155:31337:0x00000000000000000000000000000000000000b2" }] };
        case "no-tie": return { ...answer, balances: [{ ...answer.balances[0], closing: "71.000000" }] };
        case "wrong-running": return { ...answer, movements: [a, { ...b, balance_after: "75.000000" }] };
        case "out-of-order": return { ...answer, movements: [b, a] };
        case "balance-elsewhere": return { ...answer, balances: [...answer.balances, { ...answer.balances[0], account: "eip155:31337:0x00000000000000000000000000000000000000b2" }] };
        case "two-balances": return { ...answer, balances: [...answer.balances, answer.balances[0]] };
        case "no-balance": return { ...answer, balances: [] };
        case "says-endpoint": process.stderr.write(`request failed: ${req.endpoints[0]}\n`); throw new AdapterError("endpoint-failed", `no answer from ${req.endpoints[0]}`);
        case "leak-hex": process.stderr.write(`debug: 0x${BigInt(readFileSync(req.material!, "utf8")).toString(16)}\n`); return answer;
        case "slow": await new Promise(done => setTimeout(done, 60_000)); return answer;
        // a month still running, read up to ten minutes ago
        case "ten-minutes-ago": return { ...answer, movements: [], balances: [], covered: { from: req.period.from, until: new Date(Date.now() - 600_000).toISOString().slice(0, 19) + "Z" } };
        case "raw-endpoint": process.stderr.write(`request failed: ${req.endpoints[0]}\n`); return new Promise<never>(() => process.stdout.write(JSON.stringify({ version: "read-result/0", error: { code: "endpoint-failed", message: `no answer from ${req.endpoints[0]}` } }) + "\n", () => process.exit(1)));
        case "library-words": throw new Error(`could not connect to ${req.endpoints[0]}`);
        case "its-problem": return { ...answer, problems: ["one account could not be read"] };
        case "not-final": return { ...answer, covered: { from: req.period.from, until: req.period.until, final: a.time_utc } };
        // one that does not open, to no one that can be named
        case "unread-unnamed": return { ...answer, movements: [a, { ...b, party: "", amount: "0.000000", balance_after: "", reads: [], checks: "COULD NOT READ: it does not open" }], balances: [] };
        case "unread-between": return { ...answer, movements: [a, { ...b, amount: "0.000000", balance_after: "", reads: [], checks: "COULD NOT READ: it does not open" }, { ...a, time_utc: b.time_utc, balance_after: "170.000000" }], balances: [{ ...answer.balances[0], closing: "170.000000" }] };
        case "disagrees": return { ...answer, movements: [a, { ...b, amount: "-30.000000", balance_after: "69.000000", reads: [r("transfer", "-30.000000", "a"), r("balance step", "-31.000000", "b")], checks: "TWO READS DISAGREE: transfer -30.000000 vs balance step -31.000000" }], balances: [{ ...answer.balances[0], closing: "69.000000" }] };
        case "only-totals": return { ...answer, movements: [a, { ...b, reads: [r("one way", "-30.000000", "a"), r("another", "-30.000000", "b")].map(x => ({ ...x, of: "total" as const })), checks: "ONE READ ONLY: only a total this amount is part of could be read" }] };
        case "not-seen": return { ...answer, movements: [{ ...a, amount: "5.000000", balance_after: "-", reads: [r("vault", "5.000000", "a")], checks: "NOT SEEN IN THE BALANCE: a move no step accounts for" }, a, b] };
        case "unread-wrong": return { ...answer, movements: [a, { ...b, amount: "0.000000", balance_after: "", reads: [], checks: "COULD NOT READ: it does not open" }, { ...a, time_utc: b.time_utc, balance_after: "170.000000" }], balances: [{ ...answer.balances[0], closing: "171.000000" }] };
        case "short": return { ...answer, covered: { from: req.period.from, until: day(3) } };
        case "leak": process.stderr.write(`debug: ${readFileSync(req.material!, "utf8")}\n`); return answer;
        case "at-the-end": return { ...answer, movements: [a, { ...b, time_utc: req.period.until }] };
        case "late": return { ...answer, covered: { from: day(0.5), until: req.period.until } };
        case "beyond": return { ...answer, covered: { from: req.period.from, until: day(2), stopped: "access to the account ended" } };
        case "stopped": return { ...answer, movements: [], balances: [], covered: { from: req.period.from, until: new Date(Date.now() - 30_000).toISOString().replace(/\.\d{3}Z$/, "Z"), stopped: "access to the account ended" } };
        case "says-name": process.stderr.write(`reading with the permit "${JSON.parse(readFileSync(req.material!, "utf8")).name}"\n`); return answer;
        case "not-a-movement": return { ...answer, movements: [a, { ...b, amount: "-30.5e3" }] };
        case "refuse": throw new AdapterError("material-refused", "this key does not open the account");
        case "revoked-read": throw new AdapterError("access-refused", "the ledger no longer names this reader");
        case "crash": throw new Error("something the adapter did not expect");
        // answers of more than one piece of text can hold: one that its own side cannot put together, and one that the front door cannot
        case "too-long": return { ...answer, notes: Array(6000).fill("x".repeat(100_000)) };
        case "endless": for (const part = "x".repeat(1 << 20);;) await new Promise(done => process.stdout.write(part, done));
        case "silent": process.exit(0);
        default: throw new AdapterError("request-invalid", `no mode ${mode}`);
    }
}

/** What the fake ledger holds, and, in a mode named here, what a holder who lies would show instead. */
const LIES: Record<string, ((r: ReadAnswer) => ReadAnswer) | undefined> = {
    "hides-one": r => ({ ...r, movements: [r.movements[0]], balances: [{ ...r.balances![0], closing: "100.000000" }] }),
    "another-amount": r => ({ ...r, movements: [r.movements[0], { ...r.movements[1], amount: "-31.000000", reads: r.movements[1].reads.map(x => ({ ...x, amount: "-31.000000" })) }], balances: [{ ...r.balances![0], closing: "69.000000" }] }),
    "invents-one": r => ({ ...r, movements: [...r.movements, { ...r.movements[1], transaction: "0x02" }], balances: [{ ...r.balances![0], closing: "40.000000" }] }),
    "another-balance": r => ({ ...r, balances: [{ ...r.balances![0], opening: "5.000000", closing: "75.000000" }] }),
    "another-party": r => ({ ...r, movements: [{ ...r.movements[0], party: "Carol" }, r.movements[1]] }),
};
/** Whether the ledger has as much as is asked to be shown. */
const less = (shows: Shows, held: string) => typeof shows === "string" || ("at_least" in shows ? Number(held) >= Number(shows.at_least) : Number(shows.never_below) <= 0);
/** Readers with a fault in what they prove. `faulty`: its proof of a month holds nothing at all; it makes none of totals, one of other balances,
    takes one of some amount held for one of any, and makes one of more than never was less. `gullible` believes what a proof of totals holds, and
    opens less of one of balances; `numbers` believes what a proof of a month does. */
const MANY = Array.from({ length: 11 }, () => ({ n: 111 })), sumOf = (deep: unknown) => (deep as { n: number }[]).reduce((s, x) => s + x.n - 111, 70).toFixed(6);
const opens = (mode: string) => createHash("sha256").update(`the fake ledger, ${mode}`).digest("hex");

await serve(new URL("./adapter.json", import.meta.url), {
    async check(req) {
        return { live: req.settings.mode !== "revoked", until: req.settings.mode === "ends" ? "2036-01-01T00:00:00Z" : null, how: "the fake ledger says so" };
    },
    async sync(req) {
        const tries = join(req.state, `tries${req.asset ? `-${req.asset.slice(-2)}` : ""}`), n = (existsSync(tries) ? Number(readFileSync(tries, "utf8")) : 0) + 1;
        writeFileSync(tries, String(n));
        process.stderr.write(`reading from ${req.endpoints[0]}\n`);
        if (req.settings.mode === "fails-twice" && n <= 2) throw new AdapterError("endpoint-failed", `no answer from ${req.endpoints[0]}`);
        if (req.settings.mode === "hangs") await new Promise(done => setTimeout(done, 60_000));
        return { source: "0xPool", through: String(100 + n), time: new Date(Date.now() - 5_000).toISOString().slice(0, 19) + "Z", added: n };
    },
    async receive(req) {
        if (req.settings.mode === "leak") process.stderr.write(`debug: ${readFileSync(req.material!, "utf8")}\n`);
        return { to: `0x${createHash("sha256").update(req.reference).digest("hex").slice(0, 40)}`, carry: { in: "address", how: "made up for the test" } };
    },
    async read(req) {
        const mode = req.settings.mode as string, lie = LIES[mode], r = await read(lie || /^(opens-less|opens-none|soft-proof|no-proof|faulty|gullible|numbers|unsure)$/.test(mode) ? { ...req, settings: { mode: "good" } } : req), shown = lie ? lie(r) : r;
        if (!req.prove || !(lie || /^(good|ledger|opens-less|opens-none|soft-proof|faulty|gullible|numbers|unsure)$/.test(mode))) return shown;
        // less than every movement: its proof says what it is of, and only that is read by it
        if (mode === "faulty" && req.prove === "totals") return { ...shown, notes: ["it proves whole months only"] };
        if (req.prove !== "movements") return less(req.prove, shown.balances![0].closing) || (mode === "faulty" && typeof req.prove !== "string" && "never_below" in req.prove) ? { ...shown, proof: { opens: opens(mode), less: JSON.stringify(req.prove), ...(mode === "gullible" && req.prove === "totals" ? { deep: MANY } : {}) } } : shown;
        if (mode === "faulty") return { ...shown, proof: { nothing: [] } };
        if (mode === "numbers") return { ...shown, proof: { deep: MANY } };
        return { ...shown, proof: mode === "soft-proof" ? { amounts: shown.movements.map(m => m.amount) } : { opens: opens(mode), of: shown.movements.length } };
    },
    // the ledger as it is, whatever the holder showed
    async confirm(req) {
        const mode = req.settings.mode as string, grant = { id: req.grant, family: "decrypt", account: req.account, assets: req.assets } as ReadRequest["grant"];
        if (!(mode === "soft-proof" || mode === "numbers" || (mode === "faulty" && req.shows === "movements")) && req.proof.opens !== opens(mode)) throw new AdapterError("material-refused", "this proof opens nothing here");
        const r = await read({ ...req, version: "read-request/0", action: "read", grant, material: null, settings: { mode: mode === "ledger" ? "ledger" : "good" } });
        if (req.shows !== "movements") {
            const any = mode === "faulty" && typeof req.shows !== "string", said = any || (req.proof.less === JSON.stringify(req.shows) && less(req.shows, r.balances![0].closing));
            if (any) return { covered: r.covered, summary: [{ account: r.balances![0].account, asset: r.balances![0].asset, ...(req.shows as object) }] };
            if (!said && mode === "gullible" && typeof req.shows !== "string") throw new AdapterError("material-refused", "this proof is of another amount");
            if (said && mode === "faulty" && req.shows === "balances") r.balances![0].closing = "71.000000";
            if (said && mode === "gullible" && req.shows === "totals") r.balances![0].closing = sumOf(req.proof.deep);
            return { covered: r.covered, summary: !said ? [] : summaryOf({ ...r, balances: r.balances!, problems: [] }, req.shows).map(l => mode === "opens-less" || (mode === "gullible" && req.shows === "balances") ? { ...l, closing: undefined, totals: l.totals?.map(t => ({ ...t, amount: undefined })) } : l) };
        }
        if (mode === "numbers") { const told = (req.proof.deep as { n: unknown }[]).map(x => (typeof x.n === "number" ? x.n : `"${x.n}"`)); return { ...r, movements: r.movements.map(m => (told.every(n => n === 111) ? m : { ...m, party: told.join(" ") })) }; }
        // read again, two reads of one payment no longer agree; and what was held before is there too
        if (mode === "unsure") { const [x, y] = r.movements, reads = [y.reads[0], { ...y.reads[1], amount: "-31.000000" }], held: Movement = { ...x, movement: "opening", time_utc: req.period.from, amount: "0.000000", reads: [{ ...x.reads[0], amount: "0.000000" }], checks: "opening balance" }; return { ...r, movements: [held, x, { ...y, reads, checks: checkReads(reads) }] }; }
        if (mode === "opens-none") return { ...r, movements: r.movements.map((m, i) => ({ ...m, amount: "0", reads: [], checks: `COULD NOT READ: nothing is said of payment ${i + 1}` })), balances: [] };
        // one that believes the amounts in a proof: the shared test must catch it
        if (mode === "soft-proof") { const sum = (req.proof.amounts as string[]).reduce((s, a) => s + Number(a), 0).toFixed(6); return { ...r, movements: r.movements.map((m, i) => { const amount = (req.proof.amounts as string[])[i]; return { ...m, amount, reads: m.reads.map(x => ({ ...x, amount })) }; }), balances: [{ ...r.balances![0], closing: sum }] }; }
        return mode === "opens-less" ? { ...r, movements: [r.movements[0], { ...r.movements[1], amount: "0", reads: [], checks: "COULD NOT READ: the proof says nothing of it" }], balances: [] } : r;
    },
});
