/* The eERC adapter (spec/adapter.md): Avalanche's encrypted ERC-20, on any EVM chain that deploys it. Two methods:

   eerc-owner-key   the account's own BabyJubJub key, which reads its balance and cannot submit a transaction (the
                    account's Ethereum key does that). It must be the key the token's registrar holds for the account.
   eerc-auditor-key the token's auditor key: every account on the token (or the grant's one), while the key was the
                    token's auditor. It must be the registered key of an address the token named its auditor.

   The grant names the token in its assets: eip155:<chain>/eerc:<contract>, and /<ERC-20> for a converter, which holds
   several ERC-20s. The material is the BabyJubJub private key, a decimal or 0x number. Endpoints: the first reads the
   token's events, the second (if given) the balances and the wrapped ERC-20. How each amount is read: read.ts; what a read
   that is to be proven leaves: proof.ts. */
import { getAddress } from "ethers";
import { AdapterError, isoSecond, materialText, seconds, serve, type Balance, type ConfirmRequest, type Line, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { blocksFor } from "../../core/evm.js";
import { syncLogs } from "../../core/history.js";
import { units } from "../../core/spec.js";
import { byKey, publicKeyOf, scalarOf, type Product, type Pt } from "./crypto.js";
import { auditorOf, byOwnerProof, byProof, ends, proofOfAuditor, proofOfOwner } from "./proof.js";
import { byOwnerKey, holdsKey, readAuditor, readHeld, readOwner, registeredKey, tellsFrom, tokenLogs, tokenOf, type AuditRow, type Opens, type RestsOn } from "./read.js";

/** What both ways of reading need: the token, the endpoints and the blocks. */
async function open(req: Pick<ReadRequest, "period" | "positions" | "endpoints" | "settings">, assets: string[] | undefined) {
    if (assets?.length !== 1) throw new AdapterError("request-invalid", "name one eERC token in the grant's assets (eip155:<chain>/eerc:<contract>, and /<ERC-20> for a converter)");
    const [asset] = assets, both = await endpoints(req, Number(asset.split(/[:/]/)[1])), [a] = both;
    return { asset, both, a, token: await tokenOf(a, asset), span: await blocksFor(req, a), period: req.period };
}
type Opened = Awaited<ReturnType<typeof open>>;
const addressOf = (account: string) => getAddress(account.split(":")[2]);

async function read(req: ReadRequest) {
    const g = req.grant, owns = g.method === "eerc-owner-key";
    let scalar: bigint;
    try { scalar = scalarOf(BigInt(materialText(req))); }
    catch (e) { if (e instanceof AdapterError) throw e; throw new AdapterError("material-refused", "the material is not a BabyJubJub private key (a decimal or 0x number)"); }
    const pub = publicKeyOf(scalar), o = await open(req, g.assets);

    if (owns) {
        if (!g.account) throw new AdapterError("request-invalid", "an owner-key grant names its account");
        if (!(await holdsKey(o.a, o.token, addressOf(g.account), pub))) throw new AdapterError("material-refused", "this key is not the account's: the token's registrar holds another for it");
        const { rests, ...r } = await ownersBooks(o, g.account, g.id, byOwnerKey(byKey(scalar)));
        return { ...r, ...(req.prove ? { proof: proofOfOwner(scalar, req.prove === "movements" ? rests : ends(rests, o.span.first, o.span.last), r.notes) } : {}) };
    }
    const { amounts, ...r } = await auditorsBooks(o, g.account, g.id, byKey(scalar), pub, req.state);
    return { ...r, ...(req.prove ? { proof: proofOfAuditor(scalar, pub, amounts) } : {}) };
}

/** The same read by the proof it left: no key (proof.ts). */
async function confirm(req: ConfirmRequest) {
    const o = await open(req, req.assets);
    if (req.method === "eerc-owner-key") {
        const opens = byOwnerProof(req.proof, await registeredKey(o.a, o.token, addressOf(req.account))), { token, both, asset, span: { first, last, covered } } = o;
        if (req.shows !== "movements") {
            const held = first > last ? { opening: null, closing: null } : await readHeld({ endpoints: both, token, owner: addressOf(req.account), opens, first, last });
            const line: Line = { account: req.account, asset, ...(held.opening === null ? {} : { opening: units(held.opening, token.decimals) }), ...(held.closing === null ? {} : { closing: units(held.closing, token.decimals) }) };
            return { summary: [line], covered };
        }
        const { rests, ...r } = await ownersBooks(o, req.account, req.grant, opens);
        return r;
    }
    const pub = auditorOf(req.proof), { amounts, ...r } = await auditorsBooks(o, req.account, req.grant, byProof(req.proof, pub), pub, req.state);
    return r;
}

/** The account's own books, and what they rest on. */
async function ownersBooks({ asset, both, token, span }: Opened, account: string, grant: string, opens: Opens) {
    const notes: string[] = [], problems: string[] = [], balances: Balance[] = [], { first, last, covered } = span;
    if (first > last) return { movements: [], balances, covered, notes, rests: { balances: new Map(), amounts: [] } as RestsOn };
    const { movements, opening, closing, held, rests } = await readOwner({ endpoints: both, token, owner: addressOf(account), opens, first, last, grant });
    if (opening === null || closing === null) notes.push(`the ${opening === null ? "opening" : "closing"} balance ${opens.why}`);
    else balances.push({ account, asset, opening: units(opening, token.decimals), closing: units(closing, token.decimals) });
    if (!held) problems.push("COULD NOT CONFIRM: the balance at an end of the period: its ElGamal ciphertext, which the contract keeps, does not hold what its PCTs give");
    return { movements, balances, covered, notes, problems, rests };
}

/** The auditor's books, of every account on the token or of one, and the amounts in them as the auditor was sent them. */
async function auditorsBooks({ asset, both, token: t, span, period }: Opened, account: string | undefined, grant: string, product: Product, pub: Pt, state: string | undefined) {
    const only = account ? addressOf(account) : undefined, notes: string[] = [];
    const r = await readAuditor({ endpoints: both, token: t, product, pub, last: span.last, grant, state });

    // the time this key was the auditor that meets the period; outside it, the key reads nothing
    const [pf, pu] = [seconds(period.from), seconds(period.until)];
    const w = r.windows.find(x => x.from < pu && (x.until === null || x.until > pf));
    if (!w) {
        const when = r.windows.map(x => `${isoSecond(x.from)} to ${x.until === null ? "now" : isoSecond(x.until)}`).join(", ");
        return { movements: [], balances: [], notes, amounts: [], covered: { from: period.from, until: period.from, stopped: `this key was not the token's auditor during the period (it was from ${when})` } };
    }
    const mine = (a: string) => !only || a === only;
    const start = tellsFrom(r.rows.filter(x => mine(x.account)), pf, w.from);
    const tip = seconds(span.covered.until);
    const stopped = w.until !== null && w.until < pu && w.until <= tip;
    const until = stopped ? w.until! : tip;
    const inSpan = (x: AuditRow) => x.time >= start && x.time < until && x.block >= span.first && x.block <= span.last;
    const rows = r.rows.filter(x => x.m && mine(x.account) && inSpan(x));

    // each account's balance before the span and at its end, where every private movement of it so far could be read
    const balances: Balance[] = [];
    for (const a of [...new Set(r.rows.filter(x => mine(x.account) && x.time < until).map(x => x.account))].sort()) {
        const own = r.rows.filter(x => x.account === a);
        const at = (t: number) => { const last = own.filter(x => x.time < t).at(-1); return last ? last.balance : 0n; };
        const [opening, closing] = [at(start), at(until)];
        if (opening === 0n && closing === 0n && !own.some(inSpan)) continue;
        if (opening === null || closing === null) notes.push(own.some(x => !x.m && x.time < until) ? `${a} moved privately while this key was not the token's auditor: its balance is not known to it`
            : `no balance is stated for ${a}: it is the sum of all its payments, and some of them could not be read`);
        else balances.push({ account: `${t.network}:${a}`, asset, opening: units(opening, t.decimals), closing: units(closing, t.decimals) });
    }
    const covered = { from: isoSecond(start), until: isoSecond(until), ...(stopped ? { stopped: `the token named another auditor at ${isoSecond(w.until!)}: what came after is encrypted to it` } : { first: String(span.first), last: String(span.last) }), ...(span.covered.final ? { final: span.covered.final } : {}) };
    return { movements: rows.map(x => x.m!), balances, covered, notes, amounts: rows.flatMap(x => x.pct ? [x.pct] : []) };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, confirm, async sync(req) {
    const m = /^(eip155:(\d+))\/eerc:(0x[0-9a-fA-F]{40})/.exec(req.asset ?? "");
    if (!m) throw new AdapterError("request-invalid", "name the eERC contract whose history to keep as the asset (eip155:<chain>/eerc:<contract>)");
    const [a] = await endpoints(req, Number(m[2]));
    return syncLogs(a, { ...tokenLogs(a, m[1], getAddress(m[3])), state: req.state });
} });
