/* What the front door is asked, and refuses before any reader runs: each refusal by itself, with the nearest thing that must be taken beside
   it. A grant on another network, of another kind, with another's key or with none; a period outside it; two readers of one name; a source, an
   invoice or a proof that is not this reader's. (Each of these a check that could be taken out and no other test would say so: test/mutate.ts.)
     npx tsx test/asked.test.ts */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirm, confirmLess, findAdapters, networkOf, prepare, receive, review, sync, writeRead, type Ask, type Installed, type Manifest, type Method, type Review } from "../door.js";

const tmp = mkdtempSync(join(tmpdir(), "cbooks-asked-")), key = join(tmp, "key"), hers = join(tmp, "hers");
writeFileSync(key, "5e".repeat(32)); writeFileSync(hers, "7a".repeat(32));
// a reader that answers whatever it is told to
writeFileSync(join(tmp, "answer.cjs"), `let t = ""; process.stdin.on("data", d => t += d).on("end", () => { const { answer, exit } = JSON.parse(t).settings; process.stdout.write(JSON.stringify({ version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, ...answer }) + "\\n", () => process.exit(exit ?? 0)); });`);
const METHODS: Record<string, Method> = {
    "own-key": { scope: "account", revocable: "network", material: true, receive: "note", proves: ["movements", "balances"], fees: true }, "auditor-key": { scope: "asset", revocable: "forward", material: true, proves: ["movements"] },
    "no-key": { scope: "account", revocable: "network", material: false, receive: "address" }, "signed-key": { scope: "account", revocable: "none", material: true, statement: true },
    "open-account": { family: "public", scope: "account", revocable: "none", material: false } };
const reader = (over: Partial<Manifest> = {}): Installed => ({ dir: tmp, manifest: { version: "read-adapter/0", name: "one", release: "1.0.0", family: "decrypt", methods: METHODS, networks: ["eip155:*", "railgun:1"], history: "full", positions: "block",
    actions: ["read", "check", "sync", "receive", "confirm"], settings: { answer: { required: false, meaning: "what to answer" }, exit: { required: false, meaning: "and how to end" } }, run: ["node", "answer.cjs"], ...over } });
const ONE = reader(), A = "eip155:1:0x00000000000000000000000000000000000000a1", B = A.replace("a1", "b2"), USD = "eip155:1/erc7984:0x00000000000000000000000000000000000000c1", EUR = USD.replace("c1", "c2"), DEC = { from: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" };
const grant = (over: Record<string, unknown> = {}) => JSON.parse(JSON.stringify({ version: "read-grant/0", id: "urn:uuid:asked", family: "decrypt", method: "own-key", account: A, from: "2026-01-01T00:00:00Z", revocable: "network", issued_by: A, issued_at: "2026-01-01T00:00:00Z",
    material: { kind: "a key", fingerprint: "sha256:" + createHash("sha256").update("5e".repeat(32)).digest("hex"), held_by: "the test" }, ...over }));
const auditor = (over = {}) => grant({ method: "auditor-key", revocable: "forward", account: undefined, assets: [USD], ...over }), bare = (over = {}) => grant({ method: "no-key", material: undefined, ...over });
const STATEMENT = "0x" + "ab".repeat(65);

let pass = 0, fail = 0;
const check = (what: string, ok: boolean, got: unknown = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok ? "" : `: ${typeof got === "string" ? got : JSON.stringify(got)?.slice(0, 900)}`}`); ok ? pass++ : fail++; };
/** What it says; or that it was taken. */
const says = async (run: () => unknown) => { try { await run(); return "taken"; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; } };
const is = async (what: string, run: () => unknown, want: string | RegExp) => { const got = await says(run); check(what, typeof want === "string" ? got === want : want.test(got), got); };
const ask = (g: unknown, over: Partial<Ask> = {}, from = [ONE]) => prepare({ action: "read", grant: g, material: key, period: DEC, endpoints: ["https://one.example"], now: new Date("2027-02-01T00:00:00Z"), ...over }, from);

// ---- whose, of what, and where -------------------------------------------------------------------------------------------------------------------
await is("a grant as it should be is taken", () => ask(grant()), "taken");
await is("one of another family is not", () => ask(grant({ family: "view" })), "request-invalid: own-key is decrypt, the grant says view");
const open = (over = {}) => grant({ method: "open-account", family: "public", revocable: "none", material: undefined, ...over });
await is("what anyone can read is of a family of its own, beside what its reader opens", () => ask(open(), { material: null }), "taken");
await is("   and of no other", () => ask(open({ family: "decrypt" }), { material: null }), "request-invalid: open-account is public, the grant says decrypt");
await is("nor one that says it can be taken back as it cannot", () => ask(grant({ revocable: "none" })), 'request-invalid: own-key is revocable "network", the grant says "none"');
await is("one for an account has to name it", () => ask(grant({ account: undefined, assets: [USD] })), "request-invalid: own-key reads one account: the grant must name it");
await is("one for every account of an asset has to name that", () => ask(auditor({ account: A, assets: undefined })), "request-invalid: auditor-key reads an asset's accounts: the grant must name the assets");
await is("   one asset is enough", () => ask(auditor()), "taken");
check("   and says which network it is on", networkOf(auditor()) === "eip155:1" && networkOf(grant()) === "eip155:1");
await is("an asset on another network than the account is refused", () => ask(grant({ assets: [USD, EUR.replace("eip155:1/", "eip155:10/")] })), `request-invalid: the grant's asset ${EUR.replace("eip155:1/", "eip155:10/")} is not on its network eip155:1`);
await is("   as is one whose network only begins the same", () => ask(grant({ assets: [USD.replace("eip155:1/", "eip155:11/")] })), /is not on its network eip155:1$/);
const on = (network: string) => ask(grant({ account: `${network}:0x00000000000000000000000000000000000000a1` }));
for (const network of ["eip155:999", "railgun:1"]) await is(`a network it reads is taken: ${network}`, () => on(network), "taken");
for (const network of ["solana:abc", "eip1559:1", "erc:1", "railgun:11", "railgun:2"]) await is(`one it does not is refused: ${network}`, () => on(network), `method-unsupported: the one adapter does not read ${network}`);
await is("a method that no reader has is refused", () => ask(grant({ method: "other-key" })), "method-unsupported: no adapter reads the method other-key");
await is("what is no grant at all is told the first four things wrong with it", () => ask({}), /^request-invalid: the grant does not follow the specification: [^;]+; [^;]+; [^;]+; [^;]+$/);

// ---- the key -------------------------------------------------------------------------------------------------------------------------------------------
await is("a grant that needs a key is not read without one", () => ask(grant(), { material: null }), "material-refused: own-key needs the grant's material");
await is("   nor where it does not say which key is its own", () => ask(grant({ material: undefined })), "request-invalid: own-key uses material: the grant must name its fingerprint");
await is("   nor with a file that is not there", () => ask(grant(), { material: join(tmp, "nowhere") }), "material-refused: the material file does not exist");
await is("   nor with another's", () => ask(grant(), { material: hers }), /^material-refused: the material is not the grant's/);
await is("one that needs none is read without", () => ask(bare(), { material: null }), "taken");
await is("   and is handed none by mistake", () => ask(bare()), "request-invalid: no-key uses no material");
const held = ask(grant(), { material: Buffer.from("5e".repeat(32)) }), filed = ask(grant()), without = ask(bare(), { material: null });
check("a key held in memory is in no request, and handed on apart", held.secret?.toString() === "5e".repeat(32) && held.request.material === "(held in memory)" && !JSON.stringify(held.request).includes("5e5e"), held.request);
check("   one in a file is named by its place, and one that is not there by nothing", filed.request.material === key && !("secret" in filed) && without.request.material === null && !("secret" in without));
await is("a key that nothing ties to the account needs the account's own word", () => ask(grant({ method: "signed-key", revocable: "none" })), /^request-invalid: signed-key: nothing on the network ties this key to an account/);
await is("   with which it is taken", () => ask(grant({ method: "signed-key", revocable: "none", statement: STATEMENT })), "taken");
await is("   and one that the network ties to it needs none", () => ask(grant({ statement: STATEMENT })), /^request-invalid: own-key needs no statement/);

// ---- what is asked of it ---------------------------------------------------------------------------------------------------------------------------------
await is("what a reader does not do is refused", () => ask(grant(), { action: "check" }, [reader({ actions: ["read"] })]), "request-invalid: the one adapter does not answer check");
await is("   and what it does is taken", () => ask(grant(), { action: "check" }), "taken");
await is("one that reads what it watched needs the folder it watched into", () => ask(grant(), {}, [reader({ history: "watch" })]), "request-invalid: the one adapter reads what it watched: give it its state folder");
await is("   and is taken with it", () => ask(grant(), { state: tmp }, [reader({ history: "watch" })]), "taken");
const needy = [reader({ settings: { pool: { required: true, meaning: "the pool's address" }, note: { required: false, meaning: "x" } } })];
for (const settings of [{}, { pool: "" }]) await is(`a setting it needs, ${"pool" in settings ? "with nothing in it" : "left out"}, is asked for by what it means`, () => ask(grant(), { settings }, needy), `request-invalid: the one adapter needs the setting "pool": the pool's address`);
await is("   one it does not need may be left out", () => ask(grant(), { settings: { pool: "0x1" } }, needy), "taken");
await is("   and one it does not have is refused", () => ask(grant(), { settings: { pool: "0x1", poool: "0x2" } }, needy), 'request-invalid: the one adapter has no setting "poool"');
await is("   by whatever name", () => ask(grant(), { settings: { pool: "0x1", constructor: "0x2" } }, needy), 'request-invalid: the one adapter has no setting "constructor"');
const proves = (prove: Ask["prove"], g = grant(), over: Partial<Ask> = {}) => ask(g, { prove, ...over }).request.prove;
check("a proof is asked for where the method makes one", proves("movements") === "movements" && proves("balances") === "balances" && proves(undefined) === undefined, [proves("movements"), proves("balances")]);
check("   where it cannot prove totals, of the balances they make up", proves("totals") === "balances");
check("   where it cannot prove even that, of nothing", proves({ at_least: "5" }) === undefined && ask(auditor({ account: A }), { prove: "totals" }).request.prove === undefined);
check("   of no more than one account, and only with a read", proves("movements", auditor()) === undefined && proves("movements", auditor({ account: A })) === "movements" && proves("movements", grant(), { action: "check" }) === undefined);
const named = (g: unknown, over: Partial<Ask> = {}) => ask(g, { references: ["INV-1", "INV-2", "INV-1"], ...over }).request.references?.join();
check("a reader is told of invoices only where one may have an address of its own, and of each once", named(bare(), { material: null }) === "INV-1,INV-2" && named(grant()) === undefined && !("references" in ask(bare(), { material: null, references: [] }).request), [named(bare(), { material: null }), named(grant())]);

// ---- the network fees -----------------------------------------------------------------------------------------------------------------------------------------
check("fees are asked for where they are wanted, and with a read alone", ask(grant(), { fees: true }).request.fees === true && !("fees" in ask(grant()).request) && !("fees" in ask(grant(), { fees: true, action: "check" }).request));
await is("   not of a method that lists none", () => ask(bare(), { material: null, fees: true }), "request-invalid: no-key lists no network fees: they are in its movements, or the one adapter does not read them");
const ETH = "eip155:1/slip44:60", fee = (over = {}) => ({ time_utc: "2026-12-05T00:00:00Z", transaction: "0x1", asset: ETH, amount: "0.000021", ...over });
const told = (fees: object[] | undefined, wanted = true, g = grant()) => review({ result: { version: "read-result/0", adapter: { name: "one", release: "1.0.0" }, movements: [], balances: [], covered: DEC, ...(fees ? { fees } : {}) }, exit: 0, log: "", began: Date.now() }, ask(g, wanted ? { fees: true } : {}).request, ONE);
check("one of the very first second is in the read, whatever else is read beside it", told([fee({ time_utc: DEC.from })], true, grant({ assets: [USD, EUR] })).fees?.length === 1);
await is("   and one in either of two assets that are read is not", () => told([fee({ asset: EUR })], true, grant({ assets: [USD, EUR] })), /is in what is read, where it is a movement/);
check("what is listed is handed on as it is", JSON.stringify(told([fee(), fee({ transaction: "0x2" })]).fees?.map(f => f.transaction)) === '["0x1","0x2"]' && JSON.stringify(told([]).fees) === "[]" && told(undefined, false).fees === undefined);
for (const [what, run, why] of [["a list that was asked for and is not there", () => told(undefined), "was asked for the network fees, and lists none"], ["one that nobody asked for", () => told([fee()], false), "lists network fees that nobody asked for"],
    ["one from before the read", () => told([fee({ time_utc: "2026-11-30T23:59:59Z" })]), "is at 2026-11-30T23:59:59Z, and the read covers"], ["one from after it", () => told([fee({ time_utc: DEC.until })]), `is at ${DEC.until}, and the read covers`],
    ["one on another network", () => told([fee({ asset: "eip155:10/slip44:60" })]), "is in eip155:10/slip44:60, which is not on eip155:1"], ["one in the very asset that is read", () => told([fee({ asset: USD })], true, grant({ assets: [USD] })), "is in what is read, where it is a movement"],
    ["the same one twice", () => told([fee(), fee()]), "the fee of 0x1 is there twice"]] as [string, () => unknown, string][]) { const got = await says(run); check(`   ${what} breaks the contract`, got.startsWith("contract-broken: ") && got.includes(why), got); }
await is("   as does one below zero", () => told([fee({ amount: "-0.1" })]), /^contract-broken: .*\/fees\/0\/amount/);
{
    const dir = join(tmp, "with-fees"), at = (f: string) => readFileSync(join(dir, f), "utf8"), write = (r: Review) => writeRead(dir, ask(grant(), { fees: true }).request, ONE, r);
    write(told([fee()])); const listed = at("fees.csv"), named = JSON.parse(at("read.json")).files["fees.csv"]; write(told(undefined, false));
    check("they are written beside the books, which the receipt names; and are gone with the next read", listed === `time_utc,transaction,asset,amount\n2026-12-05T00:00:00Z,0x1,${ETH},0.000021\n` && named === `sha256:${createHash("sha256").update(listed).digest("hex")}` && !existsSync(join(dir, "fees.csv")) && !("fees.csv" in JSON.parse(at("read.json")).files), [listed, named]);
}

// ---- the period --------------------------------------------------------------------------------------------------------------------------------------------
const span = (g: Record<string, unknown>, period?: Ask["period"]) => { const { request: r, short } = ask(grant(g), { period }); return [r.period.from, r.period.until, ...short].join(" | "); }, LATE = { from: "2026-12-10T00:00:00Z" }, ENDS = { until: "2026-12-20T00:00:00Z" };
check("the period asked, where the grant allows it", span({}, DEC) === `${DEC.from} | ${DEC.until}`, span({}, DEC));
check("none asked: the grant's own, and to now where it has no end", span(LATE) === `${LATE.from} | 2027-02-01T00:00:00Z` && span({ ...LATE, ...ENDS }) === `${LATE.from} | ${ENDS.until}`, [span(LATE), span({ ...LATE, ...ENDS })]);
check("one that the grant outlasts ends where it was asked to; and none asked goes on to the grant's end, though that is still to come", span({ until: "2027-06-01T00:00:00Z" }, DEC) === `${DEC.from} | ${DEC.until}` && span({ ...LATE, until: "2027-06-01T00:00:00Z" }) === `${LATE.from} | 2027-06-01T00:00:00Z`, [span({ until: "2027-06-01T00:00:00Z" }, DEC), span({ ...LATE, until: "2027-06-01T00:00:00Z" })]);
check("begun before the grant: from where it begins, and said", span(LATE, DEC) === `${LATE.from} | ${DEC.until} | the grant begins at ${LATE.from}: nothing from before it was read, though ${DEC.from} was asked`, span(LATE, DEC));
check("ended after it: to where it ends, and said", span(ENDS, DEC) === `${DEC.from} | ${ENDS.until} | the grant ends at ${ENDS.until}: nothing from after it was read, though ${DEC.until} was asked`, span(ENDS, DEC));
check("the same moment written another way is not less", span({ from: "2026-12-01T00:00:00.000Z" }, DEC) === `${DEC.from} | ${DEC.until}`, span({ from: "2026-12-01T00:00:00.000Z" }, DEC));
check("part of a second is left out at both ends", span({}, { from: "2026-12-01T00:00:00.2Z", until: "2026-12-02T00:00:00.8Z" }) === "2026-12-01T00:00:01Z | 2026-12-02T00:00:00Z", span({}, { from: "2026-12-01T00:00:00.2Z", until: "2026-12-02T00:00:00.8Z" }));
await is("one wholly outside the grant is refused", () => ask(grant(ENDS), { period: { from: "2026-12-20T00:00:00Z", until: "2026-12-25T00:00:00Z" } }), `period-unavailable: the period asked is outside the grant (2026-01-01T00:00:00Z to ${ENDS.until})`);
await is("   as is one with no time in it", () => ask(grant(), { period: { from: DEC.from, until: DEC.from } }), "period-unavailable: the period asked is outside the grant (2026-01-01T00:00:00Z to revoked)");

// ---- the readers there are -----------------------------------------------------------------------------------------------------------------------------------
const folder = (name: string, readers: Record<string, object | string | null>) => { const root = join(tmp, name); for (const [dir, m] of Object.entries(readers)) { mkdirSync(join(root, dir), { recursive: true }); if (m) writeFileSync(join(root, dir, "adapter.json"), typeof m === "string" ? m : JSON.stringify(m)); } return root; };
const called = (name: string, method: string) => reader({ name, methods: { [method]: METHODS["own-key"] } }).manifest, few = folder("few", { b: called("bee", "b-key"), a: called("ay", "a-key"), notes: null });
check("every folder with a reader in it is found, in order, and any other passed over", findAdapters([few]).map(a => a.manifest.name).join() === "ay,bee", findAdapters([few]).map(a => a.manifest.name));
await is("a folder that is not there is named", () => findAdapters([few, join(tmp, "none")]), `request-invalid: no folder ${join(tmp, "none")}`);
const twins = folder("twins", { c: called("bee", "c-key") }), same = folder("same", { c: called("sea", "b-key") });
await is("two of one name are refused, in whichever folders", () => findAdapters([few, twins]), `contract-broken: two adapters are named bee: ${join(few, "b")} and ${join(twins, "c")}`);
await is("   and two that read one method", () => findAdapters([few, same]), "contract-broken: two adapters read b-key: bee and sea");
await is("one whose manifest is damaged is named", () => findAdapters([folder("bad", { x: "{" })]), /^contract-broken: .*bad\/x\/adapter\.json is not JSON/);
await is("   or does not follow the specification", () => findAdapters([folder("odd", { x: { ...called("ex", "x-key"), networks: "all" } })]), /^contract-broken: .*adapter\.json does not follow the specification: .*\/networks/);

// ---- a source to follow, an invoice, a proof ------------------------------------------------------------------------------------------------------------------
const kept = { source: "0xc1", through: "101", time: DEC.from, added: 1 }, follow = (over = {}, from = ONE, answer: object = { sync: kept }, exit = 0) => sync({ method: "auditor-key", network: "eip155:1", endpoints: ["https://one.example"], settings: { answer, exit }, ...over }, tmp, [from]);
check("a source is brought up to date", JSON.stringify(await follow()) === JSON.stringify(kept));
await is("   one whose reader keeps nothing is refused", () => follow({}, reader({ actions: ["read"] })), "request-invalid: the one adapter replays no public history: there is nothing to keep for auditor-key");
await is("   one on a network it does not read", () => follow({ network: "solana:abc" }), "method-unsupported: the one adapter does not read solana:abc");
await is("   one whose asset is on another", () => follow({ asset: EUR.replace("eip155:1/", "eip155:11/") }), /is not on eip155:1$/);
await is("   one with a setting it does not have", () => follow({ settings: { x: "1" } }), /has no setting "x"$/);
await is("   its own failure is told as it is", () => follow({}, ONE, { error: { code: "endpoint-failed", message: "no answer" } }, 1), "endpoint-failed: no answer");
await is("   and an answer with nothing kept in it, or from one that failed, is none", async () => { const x = [await says(() => follow({}, ONE, { movements: [], covered: DEC })), await says(() => follow({}, ONE, { sync: kept }, 3))]; throw new Error(x.join(" | ")); }, /did not say what it kept \(exit 0\) \| .*did not say what it kept \(exit 3\)/);

const to = { to: "0xpay", carry: { in: "note", value: "INV-1" } }, invoice = (g: unknown, over = {}, answer: object = { receive: to }, exit = 0) => receive({ grant: g, material: key, asset: USD, reference: "INV-1", endpoints: ["https://one.example"], settings: { answer, exit }, ...over }, [ONE]);
check("an invoice is told where it is to be paid", JSON.stringify(await invoice(grant({ assets: [USD] }))) === JSON.stringify(to));
await is("   not with a grant that reads everyone's account", () => invoice(auditor()), "request-invalid: this grant reads every account on an asset: the one to be paid asks with its own");
await is("   nor in an asset that is not the grant's", () => invoice(grant({ assets: [USD] }), { asset: EUR }), `request-invalid: ${EUR} is not one of the grant's assets`);
check("   where the network has nothing of its own for it, to the account itself", JSON.stringify(await invoice(grant({ method: "signed-key", revocable: "none", statement: STATEMENT, account: "eip155:1:a%3Ab" }))) === JSON.stringify({ to: "a:b", carry: { in: "nothing" } }));
await is("   an answer that carries it some other way is none", () => invoice(grant(), {}, { receive: { ...to, carry: { in: "address" } } }), "contract-broken: the one adapter did not say how to be paid (exit 0)");
await is("   nor is one from a reader that failed", () => invoice(grant(), {}, { receive: to }, 3), "contract-broken: the one adapter did not say how to be paid (exit 3)");

const line = (over = {}) => ({ account: A, asset: USD, opening: "0", closing: "5", ...over }), again = (over: object = {}, answer: object = { movements: [], balances: [], covered: DEC }) => ({ method: "own-key", grant: "urn:uuid:asked", account: A, period: DEC, proof: { shared: [] }, endpoints: ["https://one.example"], settings: { answer }, ...over });
await is("a proof is read again by the reader that made it", () => confirm(again(), [ONE]), "taken");
await is("   of a kind it does not make, by none", () => confirmLess({ ...again(), shows: { at_least: "5" } }, [ONE]), /^request-invalid: the one adapter reads no proof of .* with own-key$/);
await is("   nor with a method that proves nothing", () => confirm(again({ method: "signed-key" }), [ONE]), /^request-invalid: the one adapter reads no proof of .* with signed-key$/);
await is("   nor of an account on a network it does not read", () => confirm(again({ account: "solana:abc:me" }), [ONE]), "method-unsupported: the one adapter does not read solana:abc:me");
const less = (summary: object[] | undefined, over = {}) => confirmLess({ ...again(over, { summary, covered: DEC }), shows: "balances" }, [ONE]);
check("a summary comes back as it was asked for", JSON.stringify((await less([line(), line({ asset: EUR })])).lines.map(l => l.asset)) === JSON.stringify([USD, EUR]));
check("   also where each of several assets was asked for by name", (await less([line(), line({ asset: EUR })], { assets: [USD, EUR] })).lines.length === 2);
for (const [what, lines, over] of [["of another's account", [line({ account: B })], {}], ["of an asset that was not asked for", [line({ asset: EUR })], { assets: [USD] }], ["with one asset there twice", [line(), line({ asset: USD.toUpperCase().replace("EIP155:1/ERC7984:0X", "eip155:1/erc7984:0x") })], {}]] as [string, object[], object][])
    await is(`   one ${what} is refused`, () => less(lines, over), /^contract-broken: the one adapter answered with .* which was not asked for, or is there twice$/);
await is("   and none at all is no answer", () => confirmLess({ ...again(), shows: "balances" }, [ONE]), "contract-broken: the one adapter was asked for a summary and answered something else");

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
