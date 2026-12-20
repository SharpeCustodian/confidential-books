/* Being paid for something in particular (spec/payment-request.md): a request for each invoice, saying where to pay and what
   will say which payment it is; and, from what was then read, which invoice each payment was for.

   An invoice is known by an address of its own, or by a note on the payment, where the network has either; and failing both by
   its exact amount, which is a guess and is said to be one.

   A request can be signed: whoever changes it on its way to the payer would otherwise be paid instead. Node built-ins only. */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Receive } from "./adapter.js";
import { putOnce, putWhole } from "./whole.js";
import { csvCell, grouped, isProblem, keyOf, rawUnits, sameId, scaled, units, type Movement } from "./spec.js";

export interface PaymentRequest extends Receive { version: "payment-request/0"; id: string; grant?: string; account: string; asset: string; amount: string; unit?: string; payer?: string; payee?: string; due?: string; issued_at: string;
    signature?: { alg: "Ed25519"; key: string; value: string } }

/** An invoice's number as it is compared, and as an address is made from it: whoever copies one may change its case. */
export const canonical = (id: string): string => id.trim().toUpperCase();
/** The invoices a note names, where it names any: the whole of it, or a word in it ("Invoice INV-7, thank you"). */
function namedIn(note: string, ids: Map<string, PaymentRequest>): PaymentRequest[] {
    const whole = ids.get(canonical(note));
    if (whole) return [whole];
    // a number is made of these characters, and ends with one a sentence would not add
    const words = note.split(/[^A-Za-z0-9._/-]+/).flatMap(w => [w, w.replace(/[._/-]+$/, "")]);
    return [...new Set(words.map(w => ids.get(canonical(w))).filter(r => r !== undefined))];
}

/** An amount as an integer of 10⁻³⁸, fine enough for any token. */
const exact = (amount: string) => rawUnits(amount, 38);

export type Status = "paid" | "overpaid" | "part paid" | "unpaid" | "overdue";
export interface Payment { transaction: string; time_utc: string; amount: string; how: "its own address" | "its note" | "its amount alone" }
/** How an invoice stands: what came for it, and whether that is what was asked. */
export interface Standing { request: PaymentRequest; received: string; status: Status; payments: Payment[] }

/** The movements, each payment in with the invoice it was for in `matched`; how every invoice stands; what is wrong; and what was
    only guessed. `at` is the time the standing is of: the end of what was read. */
export function matchRequests(movements: Movement[], requests: PaymentRequest[], at: string, names: Map<string, string> = new Map()): { movements: Movement[]; standing: Standing[]; problems: string[]; guesses: string[] } {
    const ids = new Map<string, PaymentRequest>(), problems: string[] = [], guesses: string[] = [], payments = new Map<PaymentRequest, Payment[]>(requests.map(r => [r, []]));
    for (const r of requests) { if (ids.has(canonical(r.id))) problems.push(`TWO REQUESTS are numbered ${r.id}: only the first is matched`); else ids.set(canonical(r.id), r); }
    const matched = movements.map(m => ({ ...m })), saying = (m: Movement) => `${m.amount} at ${m.time_utc}${m.transaction && ` (${m.transaction})`}`;
    const isPayment = (m: Movement) => m.movement === "received" && rawUnits(m.amount, 38) > 0n, on = (m: Movement, r: PaymentRequest) => sameId(m.account, r.account) && sameId(m.asset, r.asset);
    const payerOf = (m: Movement) => names.get(m.party.toLowerCase());
    const pay = (m: Movement, r: PaymentRequest, how: Payment["how"]) => {
        m.matched = `invoice ${r.id}${how === "its amount alone" ? " (by its amount alone)" : ""}`;
        // whoever was asked is who the books know, where they have no name of their own for the address it came from
        if (r.payer && how !== "its amount alone" && !payerOf(m)) m.party = r.payer;
        payments.get(r)!.push({ transaction: m.transaction, time_utc: m.time_utc, amount: m.amount, how });
        if (isProblem(m.checks)) problems.push(`INVOICE ${r.id}: the payment of ${saying(m)} is not confirmed: ${m.checks}`);
    };

    // what a payment says of itself
    const silent: Movement[] = [];
    for (const m of matched.filter(isPayment)) {
        const named = m.reference ? namedIn(m.reference, ids) : [];
        if (named.length > 1) { m.matched = "NAMES SEVERAL INVOICES"; problems.push(`NAMES SEVERAL INVOICES (${named.map(r => r.id).join(", ")}): the payment of ${saying(m)}`); continue; }
        const [r] = named;
        if (!r) { silent.push(m); continue; }
        if (!on(m, r)) { m.matched = `invoice ${r.id}, IN ANOTHER ASSET OR ACCOUNT`; problems.push(`INVOICE ${r.id} asks for ${r.asset} to ${r.account}: the payment of ${saying(m)} was in ${m.asset} to ${m.account}`); continue; }
        pay(m, r, m.via && r.carry.in === "address" ? "its own address" : "its note");
    }
    // and for one that says nothing: the one open invoice of exactly its amount, where no other payment could be that one's
    // nor another invoice this one's
    const alike = (x: { account: string; asset: string; amount: string }) => `${keyOf(x)} ${exact(x.amount)}`;
    const open = grouped([...ids.values()].filter(r => !payments.get(r)!.length).map(r => ({ r, since: Date.parse(r.issued_at), claims: 0 })), x => alike(x.r));
    /** How many invoices a payment could be of, and the first few of them: where everyone pays the same, that is every open one. */
    const fitting = (m: Movement) => {
        const at = Date.parse(m.time_utc), who = payerOf(m), few: { r: PaymentRequest; claims: number }[] = []; let n = 0;
        // a note with a number in it says something, if it names no invoice here: its amount does not overrule it
        if (!/\d/.test(m.reference ?? "")) for (const x of open.get(alike(m)) ?? []) if (at >= x.since && (!x.r.payer || !who || who === x.r.payer)) { x.claims++; if (++n <= 5) few.push(x); }
        return { m, n, few };
    };
    for (const { m, n, few } of silent.map(fitting)) {
        const [{ r, claims } = { r: undefined, claims: 0 }] = few, rivals = n === 1 ? claims : 0, more = n > few.length ? ` or ${n - few.length} more` : "";
        if (r && rivals === 1) { pay(m, r, "its amount alone"); guesses.push(`INVOICE ${r.id}: taken as paid by ${saying(m)}, which says nothing of what it is for: only its amount fits`); }
        else if (n) { m.matched = `COULD BE ${few.map(x => `invoice ${x.r.id}`).join(" or ")}${more}`; problems.push(`COULD BE ${few.map(x => x.r.id).join(" or ")}${more}${rivals > 1 ? `, as could ${rivals - 1} other payment${rivals > 2 ? "s" : ""}` : ""}: the payment of ${saying(m)}`); }
        else problems.push(`NO INVOICE for the payment of ${saying(m)}${m.reference ? `, which says "${m.reference}"` : ""}`);
    }

    const standing = [...payments].map(([request, list]): Standing => {
        const got = list.reduce((s, p) => s + exact(p.amount), 0n), asked = exact(request.amount), late = request.due !== undefined && Date.parse(at) > Date.parse(`${request.due}T23:59:59Z`);
        const { scale: places } = scaled([request.amount, ...list.map(p => p.amount)]), text = units(got, 38);
        return { request, payments: list, received: places ? text.slice(0, text.indexOf(".") + 1 + places) : text.slice(0, text.indexOf(".")),
            status: got === asked ? "paid" : got > asked ? "overpaid" : late ? "overdue" : got > 0n ? "part paid" : "unpaid" };
    });
    return { movements: matched, standing, problems, guesses };
}

/** The invoice a movement was matched to, where it was. */
export const invoiceOf = (m: Movement): string | undefined => /^invoice ([^\s,]+)(?: \(by its amount alone\))?$/.exec(m.matched)?.[1];

/** invoices.csv: one line an invoice. */
export const invoicesCsv = (standing: Standing[]): string => ["invoice,payer,asset,amount,issued,due,received,status,payments,known_by",
    ...standing.map(s => [s.request.id, s.request.payer ?? "", s.request.asset, s.request.amount, s.request.issued_at.slice(0, 10), s.request.due ?? "", s.received, s.status,
        s.payments.map(p => p.transaction).join(" "), [...new Set(s.payments.map(p => p.how))].join(" and ")].map(csvCell).join(","))].join("\n") + "\n";

/** The networks a payer may know by name. Any other is called by its id. */
const NETWORKS: Record<string, string> = { "eip155:1": "Ethereum", "eip155:10": "OP Mainnet", "eip155:56": "BNB Chain", "eip155:137": "Polygon", "eip155:8453": "Base", "eip155:42161": "Arbitrum One", "eip155:43114": "Avalanche C-Chain",
    "eip155:11155111": "Ethereum Sepolia, a TEST network", "eip155:84532": "Base Sepolia, a TEST network", "railgun:1": "Railgun on Ethereum", "railgun:56": "Railgun on BNB Chain", "railgun:137": "Railgun on Polygon", "railgun:42161": "Railgun on Arbitrum One",
    "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "Solana", "aleo:mainnet": "Aleo" };

/** What to send the payer: in words, and as a link a wallet opens where the network has one. */
export function forThePayer(r: PaymentRequest): string {
    const cut = r.asset.indexOf("/"), network = r.asset.slice(0, cut), token = r.asset.slice(cut + 1).replace(/^[-a-z0-9]+:/, ""), { carry } = r;
    return [`Invoice ${r.id}${r.payee ? ` from ${r.payee}` : ""}${r.payer ? `, to ${r.payer}` : ""}`, "", `Please pay exactly ${r.amount}${r.unit ? ` ${r.unit}` : ""}${r.due ? ` by ${r.due}` : ""}.`, "",
        `Network:  ${NETWORKS[network] ?? network}`, `Currency: ${r.unit ? `${r.unit}, ` : ""}the token ${decodeURIComponent(token)}`, `Pay to:   ${r.to}`, ...(carry.in === "note" ? [`Note:     ${carry.value}`] : []), "",
        carry.in === "address" ? "This address is for this invoice alone. Any wallet on this network can pay it."
            : carry.in === "note" ? "Please put the note on the payment as it is written here: it is how we know which invoice was paid."
            : "The network has no place for a note: please pay the exact amount, in one payment.",
        ...(carry.how ? [carry.how] : []), ...(r.uri ? ["", "Or open this link in your wallet:", r.uri] : []),
        ...(r.signature ? ["", "This invoice is signed. Before you pay, check the file that came with this text, with the key we gave you:", `cbooks verify --request ${fileOf(r.id)} --signer (our key)`] : [])].join("\n") + "\n";
}

/** The file a request is kept in, by its number. */
export const fileOf = (id: string): string => `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;

// ---- signed, so that no one between the two can change where it is paid -------------------------------------------------

/** All that a request says but its signature, in the one way it is signed: its fields by name (RFC 8785; every value is text). */
const inOneWay = (v: unknown): string => typeof v !== "object" || !v ? JSON.stringify(v) : `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${inOneWay(x)}`).join(",")}}`;
const signedText = ({ signature: _, ...r }: PaymentRequest): Buffer => Buffer.from(`confidential-books payment-request/0\n${inOneWay(r)}`);
const keyId = (key: Buffer): string => `sha256:${createHash("sha256").update(key).digest("hex")}`;

/** The request, signed with the Ed25519 key in `dir`, which is made where there is none (the seal uses the same one: seal/). */
export function signRequest(r: PaymentRequest, dir: string): { request: PaymentRequest; signer: string } {
    const file = join(dir, "ed25519.key.pem");
    if (!existsSync(file)) {
        const pair = generateKeyPairSync("ed25519");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        putOnce(file, pair.privateKey.export({ type: "pkcs8", format: "pem" }), 0o600);
    }
    const key = createPrivateKey(readFileSync(file)), own = createPublicKey(key).export({ type: "spki", format: "der" });
    if (!existsSync(join(dir, "ed25519.pub.der"))) putWhole(join(dir, "ed25519.pub.der"), own);
    return { request: { ...r, signature: { alg: "Ed25519", key: own.toString("base64"), value: sign(null, signedText(r), key).toString("base64") } }, signer: keyId(own) };
}

/** For whoever is asked to pay: is the request in this file as it was signed, and by whom? Anyone can sign one with a key of
    their own, so it says nothing until `signer` is the key the payee gave some other way. */
export function checkRequest(text: string, r: PaymentRequest, signer?: string): { signer?: string; checks: { what: string; ok: boolean; why?: string }[] } {
    const { signature: s } = r, der = s && Buffer.from(s.key, "base64"), by = der && keyId(der);
    const check = (what: string, why: string | false) => ({ what, ok: !why, ...(why ? { why } : {}) });
    // a file that says something twice shows a person one and a program the other
    const once = text.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1") === JSON.stringify(r);
    // base64 can be written more ways than one, and a file that was not touched is written in the one it was made in
    const asMade = (text: string) => Buffer.from(text, "base64").toString("base64") === text;
    const sound = () => { try { if (!asMade(s!.key) || !asMade(s!.value)) return false; const key = createPublicKey({ key: der!, format: "der", type: "spki" }); return key.asymmetricKeyType === "ed25519" && verify(null, signedText(r), key, Buffer.from(s!.value, "base64")); } catch { return false; } };
    return { signer: by, checks: [check("it says each thing once", !once && "something in it is there twice, or written in a way of its own"),
        check("it is signed, and nothing in it has changed since", !s ? "it is not signed: nothing shows who made it" : !sound() && "the signature is not over what it says now"),
        ...(signer ? [check("it was signed by the one you name", by !== signer && `it was signed with ${by ?? "no key"}, not ${signer}`)] : [])] };
}
