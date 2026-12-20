/* Would the tests notice if the code were wrong? Errors are put into a copy of the shared code, one at a time, in every condition,
   comparison, sum, number, default and step that does something, and the tests are run on the copy until one fails. What no test
   notices is listed: a missing test, or a change that changes nothing. It takes hours; nothing else runs it.
       npx tsx test/mutate.ts <folder for copies and results> [--only door.ts,books.ts] [--workers 6] [--list]
   A run that was stopped goes on where it was. RACE=100 for the lock's own file: its races are made shorter for every other. On macOS each copy runs where it can write to its own folder only, and speak to this
   computer only: code that is wrong on purpose may delete what it should not. */
import ts from "typescript";
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [folder, ...rest] = process.argv.slice(2), flag = (name: string) => { const i = rest.indexOf(name); return i < 0 ? undefined : rest[i + 1]; };
if (!folder) throw new Error("say where the copies and the results go");
const ROOT = fileURLToPath(new URL("../..", import.meta.url)), WORKERS = Number(flag("--workers") ?? 6);
// each file with the tests that reach it, the quickest first
const QUICK = ["units", "golden", "months", "books", "requests", "fuzz"], FILES: Record<string, string[]> = {
    "core/spec.ts": [...QUICK, "shared", "door", "holder"], "core/books.ts": ["golden", "months", "books", "fuzz", "door"], "core/ledger.ts": ["units", "months", "shared"], "core/summary.ts": ["units", "months", "door", "holder"],
    "core/requests.ts": ["golden", "requests", "command", "fuzz", "door"], "core/adapter.ts": ["adapter", "months", "shared", "door"], "core/history.ts": ["fuzz", "shared", "door", "size"], "core/evm.ts": ["endpoint", "shared"], "core/erc7984.ts": ["proofs", "shared"],
    "core/endpoint.ts": ["endpoint", "shared"], "core/lock.ts": ["shared", "holder", "options"], "core/whole.ts": ["whole", "holder", "crash"], "core/follow.ts": ["follow", "shared", "door"], "core/same-key.ts": ["proofs"], "core/door.ts": ["asked", "answers", "months", "books", "fuzz", "door", "holder"],
    "core/view.ts": ["answers", "command", "holder", "door", "options"], "core/holder.ts": ["log", "command", "holder", "crash", "options"], "core/cbooks.ts": ["command", "door", "holder", "options"], "seal/lib.mjs": ["seal", "holder"], "seal/seal.mjs": ["seal", "holder"], "seal/verify.mjs": ["seal", "holder"] };

interface Change { file: string; line: number; at: number; end: number; to: string; was: string }
/** Every single change this makes to a file. */
function changes(file: string): Change[] {
    const text = readFileSync(join(ROOT, file), "utf8"), src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS), out: Change[] = [], K = ts.SyntaxKind;
    const put = (n: ts.Node, to: string) => { const at = n.getStart(src); out.push({ file, line: src.getLineAndCharacterOfPosition(at).line + 1, at, end: n.getEnd(), to, was: n.getText(src) }); };
    const said = (n: ts.Node): boolean => ts.isStringLiteralLike(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && (said(n.left) || said(n.right))) || (ts.isParenthesizedExpression(n) && said(n.expression));
    const SWAP = new Map<ts.SyntaxKind, string>([[K.LessThanToken, "<="], [K.LessThanEqualsToken, "<"], [K.GreaterThanToken, ">="], [K.GreaterThanEqualsToken, ">"], [K.EqualsEqualsEqualsToken, "!=="], [K.ExclamationEqualsEqualsToken, "==="],
        [K.AmpersandAmpersandToken, "||"], [K.BarBarToken, "&&"], [K.PlusToken, "-"], [K.MinusToken, "+"], [K.AsteriskToken, "/"], [K.SlashToken, "*"], [K.PercentToken, "*"], [K.PlusEqualsToken, "-="], [K.MinusEqualsToken, "+="]]);
    const OTHER = new Map([["some", "every"], ["every", "some"], ["min", "max"], ["max", "min"]]);
    const visit = (n: ts.Node): void => {
        if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
        if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) { const c = ts.isIfStatement(n) ? n.expression : n.condition; put(c, "true"); put(c, "false"); }
        else if (ts.isBinaryExpression(n)) {
            const op = n.operatorToken, to = SWAP.get(op.kind);
            if (to && !(to === "-" && (said(n.left) || said(n.right))) && !(to === "-=" && said(n.right))) put(op, to);
            if (op.kind === K.QuestionQuestionToken) put(n, n.left.getText(src));
        } else if (ts.isPrefixUnaryExpression(n) && (n.operator === K.ExclamationToken || n.operator === K.MinusToken)) put(n, `(${n.operand.getText(src)})`);
        else if (ts.isNumericLiteral(n)) put(n, `${n.getText(src)} + 1`.replace(/^(.*)$/, ts.isPropertyAssignment(n.parent) && n.parent.name === n ? "$1" : "($1)"));
        else if (ts.isBigIntLiteral(n)) put(n, `(${n.getText(src)} + 1n)`);
        else if (n.kind === K.TrueKeyword) put(n, "false"); else if (n.kind === K.FalseKeyword) put(n, "true");
        else if (ts.isExpressionStatement(n) && !ts.isStringLiteralLike(n.expression)) put(n, ";");
        else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const name = n.expression.name.text;
            if (["filter", "sort", "reverse", "slice", "trim"].includes(name)) put(n, n.expression.expression.getText(src));
            if (OTHER.has(name)) put(n.expression.name, OTHER.get(name)!);
        }
        n.forEachChild(visit);
    };
    visit(src);
    const seen = new Set<string>();
    return out.filter(c => c.to !== c.was && c.to !== `(${c.was})` && !seen.has(`${c.at} ${c.end} ${c.to}`) && Boolean(seen.add(`${c.at} ${c.end} ${c.to}`)));
}

const only = flag("--only")?.split(","), all = Object.keys(FILES).filter(f => !only || only.includes(f.split("/")[1])).flatMap(changes), name = (c: Change) => `${c.file}:${c.line}:${c.at} ${c.to}`;
if (rest.includes("--list")) { const n = new Map<string, number>(); for (const c of all) n.set(c.file, (n.get(c.file) ?? 0) + 1); for (const [f, k] of n) console.log(`${String(k).padStart(5)}  ${f}`); console.log(`${String(all.length).padStart(5)}  in all`); process.exit(0); }

mkdirSync(folder, { recursive: true });
const HERE = realpathSync(folder), RESULTS = join(HERE, "results.jsonl"), started = Date.now();
const done = new Map<string, string>((existsSync(RESULTS) ? readFileSync(RESULTS, "utf8").trim().split("\n").filter(Boolean) : []).map(l => JSON.parse(l)).map(r => [`${r.file}:${r.line}:${r.at} ${r.to}`, r.result]));
function copy(worker: number): string {
    const dir = join(HERE, `copy-${worker}`); rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "tmp"), { recursive: true });
    for (const d of ["core", "spec", "seal"]) cpSync(join(ROOT, d), join(dir, d), { recursive: true, filter: f => !/node_modules|\/rust|\/keys/.test(f.slice(ROOT.length)) });
    for (const f of readdirSync(ROOT)) if (!f.startsWith(".") && !existsSync(join(dir, f))) symlinkSync(join(ROOT, f), join(dir, f));       // the readers: to be read only
    for (const d of ["core", "seal"]) if (existsSync(join(ROOT, d, "node_modules"))) symlinkSync(join(ROOT, d, "node_modules"), join(dir, d, "node_modules"));
    return dir;
}
/** One test on a copy: what failed first, or nothing. It is stopped at its first failure. */
const run = (dir: string, test: string, limit: number, first: number[] = []) => new Promise<string>(resolve => {
    rmSync(join(dir, "tmp"), { recursive: true, force: true }); mkdirSync(join(dir, "tmp"));
    const box = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${dir}") (subpath "/dev"))(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))`;
    const what = test === "seal" ? [process.execPath, join(dir, "seal/test.mjs")] : [join(dir, "core/node_modules/.bin/tsx"), `test/${test}${test === "size" ? "" : ".test"}.ts`, ...({ fuzz: ["500"], size: ["150000", "60"] }[test] ?? [])], [cmd, ...args] = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-p", box, ...what] : what;
    const child = spawn(cmd, args, { cwd: join(dir, test === "seal" ? "seal" : "core"), detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: join(dir, "tmp"), npm_config_cache: join(dir, "tmp/npm"), npm_config_update_notifier: "false", NODE_OPTIONS: "--max-old-space-size=1500", AT_ONCE: "3", RACE: process.env.RACE ?? "15", FIRST: first.join() } });
    let out = "", failed = ""; const end = (why: string) => { if (!failed) { failed = why; try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } } };
    const timer = setTimeout(() => end("timed out"), limit);
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", d => { out = (out + d).slice(-20_000); const f = /^FAIL.*$/m.exec(out); if (f) end(f[0].slice(0, 160)); });
    child.on("close", code => { clearTimeout(timer); try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } resolve(failed || (code ? `exit ${code}: ${(/^.*rror.*$/m.exec(out)?.[0] ?? out.trim().split("\n").at(-1) ?? "").slice(0, 140)}` : "")); });
});

// the code as it is must pass, as many copies at once as there will be: that is how long each test may take, too
const takes = new Map<string, number>(), dirs = Array.from({ length: WORKERS }, (_, i) => copy(i)), tests = [...new Set(all.flatMap(c => FILES[c.file]))];
for (const t of tests) { const at = Date.now(), failed = (await Promise.all(dirs.map(d => run(d, t, 1_800_000)))).find(Boolean); if (failed) { console.error(`the tests fail with nothing changed: ${t}: ${failed}`); process.exit(1); } takes.set(t, Date.now() - at); console.log(`unchanged, ${WORKERS} at once: ${t} passes in ${Math.round((Date.now() - at) / 1000)} s`); }

// what caught the errors nearest to this one is tried first
const caught: { file: string; line: number; part: number; by: string }[] = [], nearest = (c: Change, t: string) => [...new Set(caught.filter(x => x.file === c.file && x.by === t).sort((a, b) => Math.abs(a.line - c.line) - Math.abs(b.line - c.line)).map(x => x.part))].slice(0, 8);
// and what earlier runs of this folder found counts too
if (existsSync(RESULTS)) for (const r of readFileSync(RESULTS, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l))) { const part = /^FAIL {2}\(part (\d+)\)/.exec(r.why ?? ""); if (part) caught.push({ file: r.file, line: r.line, part: Number(part[1]), by: r.by }); }
const left = all.filter(c => !done.has(name(c))); let n = all.length - left.length;
console.log(`${all.length} changes, ${n} of them done before`);
await Promise.all(dirs.map(async dir => { for (let c; (c = left.shift()); ) {
    const path = join(dir, c.file), text = readFileSync(join(ROOT, c.file), "utf8"); let why = "", by = "";
    writeFileSync(path, text.slice(0, c.at) + c.to + text.slice(c.end));
    for (const t of FILES[c.file]) if ((why = await run(dir, t, 30_000 + takes.get(t)! * 3, nearest(c, t)))) { by = t; break; }
    const part = /^FAIL {2}\(part (\d+)\)/.exec(why); if (part) caught.push({ file: c.file, line: c.line, part: Number(part[1]), by });
    writeFileSync(path, text);
    const result = why ? "noticed" : "NOT NOTICED"; done.set(name(c), result); n++;
    appendFileSync(RESULTS, JSON.stringify({ ...c, result, by, why }) + "\n");
    if (!why || n % 50 === 0) console.log(`${n}/${all.length}, ${Math.round((Date.now() - started) / 60000)} min${why ? "" : `  NOT NOTICED  ${c.file}:${c.line}  ${c.was.replace(/\s+/g, " ").slice(0, 90)}  ->  ${c.to.replace(/\s+/g, " ").slice(0, 60)}`}`);
} }));
for (const d of dirs) rmSync(d, { recursive: true, force: true });
const missed = all.filter(c => done.get(name(c)) !== "noticed").length;
console.log(`${all.length - missed} of ${all.length} errors noticed, ${missed} not`);
