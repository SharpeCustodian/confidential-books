/* The shared test's cases for the Canton adapter (spec/adapter.md), on a local Canton sandbox with authentication on
   (see README.md), with Splice's reference CIP-56 token (splice-test-token-v1) and the standard's interface packages:
     the issuer mints 1,000 to the company and 100 to a customer;
     the company pays a vendor 250 (transfer offer, vendor accepts);
     the customer pays the company 50 (offer, company accepts);
     the company offers a vendor 30, then withdraws it (no movement);
     two customers' payments, 40 and 60, are accepted in one transaction: two movements, each from whoever paid it.
   Beside it, what must not be in the month: a contract of a stranger's own template (test/stranger) that says it is 1,000,000
   USD held by the company, which the token's issuer never signed. And a busy party: 260 receipts, more than the participant
   gives at once.
   Then four users: a reader with CanReadAs(company); a second, whose right the operator removes; a reader of the vendor
   only; and a user that can act for the company. Writes each user's token to OUT, readable by this user
   only, and conformance-case.json; run the cases at once, as the tokens last 240 seconds:
     SPLICE_DARS=<splice>/daml/dars OUT=<scratch dir> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform <scratch dir>/conformance-case.json
   Env: CANTON_JSON (default http://127.0.0.1:7575), CANTON_SECRET (the sandbox's local test secret). */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, testToken } from "../src/ledger.js";
import { REASON, HOLDING, caip, networkOf } from "../src/read.js";

const BASE = process.env.CANTON_JSON ?? "http://127.0.0.1:7575", SECRET = process.env.CANTON_SECRET ?? "local-sandbox-secret-for-hmac-sha256-only-32b";
const DARS = process.env.SPLICE_DARS!;
const as = (user: string) => new Ledger(BASE, testToken(SECRET, user));
const admin = as("participant_admin");

// packages: the standard's interfaces and the reference token
for (const d of ["splice-api-token-metadata-v1-1.0.0", "splice-api-token-holding-v1-1.0.0", "splice-api-token-transfer-instruction-v1-1.0.0", "splice-api-token-allocation-v1-1.0.0",
    "splice-api-token-allocation-instruction-v1-1.0.0", "splice-token-standard-utils-2.0.2", "splice-test-token-v1-1.0.3"])
    await admin.call("POST", "/v2/packages", undefined, readFileSync(`${DARS}/${d}.dar`));
const stranger = fileURLToPath(new URL("stranger", import.meta.url));
execFileSync("dpm", ["build"], { cwd: stranger, env: { ...process.env, SPLICE_DARS: DARS }, stdio: ["ignore", "ignore", "inherit"] });
await admin.call("POST", "/v2/packages", undefined, readFileSync(`${stranger}/.daml/dist/stranger-1.0.0.dar`));

// parties, a setup user that may act for all of them, and the reader
const run = randomUUID().slice(0, 8);
const party = async (hint: string) => (await admin.post("/v2/parties", { partyIdHint: `${hint}-${run}` })).partyDetails.party as string;
const [issuer, company, vendor, customer, another, mallory, busy] = await Promise.all(["issuer", "company", "vendor", "customer", "another", "mallory", "busy"].map(party));
await admin.post("/v2/users", { user: { id: `setup-${run}`, primaryParty: issuer }, rights: [issuer, company, vendor, customer, another, mallory, busy].flatMap(p => [{ kind: { CanActAs: { value: { party: p } } } }]) });
const setup = as(`setup-${run}`);

const T = "#splice-test-token-v1:Splice.Testing.Tokens.TestTokenV1";
const FACTORY = "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory";
const INSTR = "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction";
const meta = { values: {} }, extraArgs = { context: { values: {} }, meta };
const usd = { admin: issuer, id: "USD" };
const submit = async (actAs: string[], commands: unknown[], readAs: string[] = []) =>
    (await setup.post("/v2/commands/submit-and-wait-for-transaction", { commands: { commands, commandId: randomUUID(), actAs, readAs, userId: `setup-${run}` },
        transactionFormat: { transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS", eventFormat: { filtersByParty: Object.fromEntries(actAs.map(p => [p, { cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }] }])), verbose: false } } })).transaction;
const created = (tx: any, entity: string) => tx.events.map((e: any) => e.CreatedEvent).filter((c: any) => c && c.templateId.endsWith(entity)).map((c: any) => c.contractId as string);
const mint = async (owner: string, amount: string) => created(await submit([issuer, owner], [{ CreateCommand: { templateId: `${T}:Token`, createArguments: { holding: { owner, instrumentId: usd, amount, lock: null, meta } } } }]), ":Token")[0];
const now = new Date(Date.now() - 60_000).toISOString(), later = new Date(Date.now() + 3600_000).toISOString();
const offer = async (sender: string, receiver: string, amount: string, inputs: string[], reason?: string) =>
    created(await submit([sender], [{ ExerciseCommand: { templateId: FACTORY, contractId: rules, choice: "TransferFactory_Transfer",
        choiceArgument: { expectedAdmin: issuer, transfer: { sender, receiver, amount, instrumentId: usd, requestedAt: now, executeBefore: later, inputHoldingCids: inputs, meta: reason ? { values: { [REASON]: reason } } : meta }, extraArgs } } }], [issuer]), ":TokenTransferOffer")[0];
const accept = (receiver: string, cid: string) => submit([receiver], [{ ExerciseCommand: { templateId: INSTR, contractId: cid, choice: "TransferInstruction_Accept", choiceArgument: { extraArgs } } }]);
const withdraw = (sender: string, cid: string) => submit([sender], [{ ExerciseCommand: { templateId: INSTR, contractId: cid, choice: "TransferInstruction_Withdraw", choiceArgument: { extraArgs } } }]);
const holdings = async (owner: string) => ((await setup.post("/v2/state/active-contracts", { activeAtOffset: (await setup.get("/v2/state/ledger-end")).offset,
    eventFormat: { filtersByParty: { [owner]: { cumulative: [{ identifierFilter: { InterfaceFilter: { value: { interfaceId: HOLDING, includeInterfaceView: true } } } }] } }, verbose: false } })) as any[])
    .map(r => r.contractEntry?.JsActiveContract?.createdEvent).filter((e: any) => e && e.interfaceViews?.[0]?.viewValue?.owner === owner && !e.interfaceViews[0].viewValue.lock).map((e: any) => e.contractId as string);

const rules = created(await submit([issuer], [{ CreateCommand: { templateId: `${T}:TokenRules`, createArguments: { admin: issuer } } }]), ":TokenRules")[0];
const began = Date.now() - 60_000;
await mint(company, "1000.0");
await mint(customer, "100.0");
await accept(vendor, await offer(company, vendor, "250.0", await holdings(company)));
await accept(company, await offer(customer, company, "50.0", await holdings(customer), "Invoice INV-1041"));
await withdraw(company, await offer(company, vendor, "30.0", await holdings(company)));
await mint(another, "60.0");
const both = [await offer(customer, company, "40.0", await holdings(customer), "INV-1042"), await offer(another, company, "60.0", await holdings(another), "INV-1043")];
await submit([company], both.map(contractId => ({ ExerciseCommand: { templateId: INSTR, contractId, choice: "TransferInstruction_Accept", choiceArgument: { extraArgs } } })));
// one transaction that offers 10 to the vendor and burns 5: the 5 went to no one, and least of all to the vendor
const five = await mint(company, "5.0"), others = (await holdings(company)).filter(c => c !== five);
const mixed = await submit([company, issuer], [{ ExerciseCommand: { templateId: `${T}:Token`, contractId: five, choice: "Archive", choiceArgument: {} } }, { ExerciseCommand: { templateId: FACTORY, contractId: rules, choice: "TransferFactory_Transfer",
    choiceArgument: { expectedAdmin: issuer, transfer: { sender: company, receiver: vendor, amount: "10.0", instrumentId: usd, requestedAt: now, executeBefore: later, inputHoldingCids: others, meta }, extraArgs } } }]);
await withdraw(company, created(mixed, ":TokenTransferOffer")[0]);
await submit([mallory], [{ CreateCommand: { templateId: "#stranger:Stranger:Lookalike", createArguments: { maker: mallory, says: { owner: company, instrumentId: usd, amount: "1000000.0", lock: null, meta } } } }]);
const RECEIPTS = 260;
for (let i = 0; i < RECEIPTS; i += 20) await Promise.all(Array.from({ length: Math.min(20, RECEIPTS - i) }, () => mint(busy, "1.0")));

// the users: what each may do is the participant's to enforce
const OUT = process.env.OUT ?? (() => { throw new Error("set OUT to a scratch folder"); })();
const rights = (kind: string, p: string) => ({ kind: { [kind]: { value: { party: p } } } });
const user = async (name: string, granted: unknown[]) => { await admin.post("/v2/users", { user: { id: `${name}-${run}`, primaryParty: "" }, rights: granted }); return `${name}-${run}`; };
const reader = await user("reader", [rights("CanReadAs", company)]);
const removed = await user("removed", [rights("CanReadAs", company)]);
await admin.call("PATCH", `/v2/users/${removed}/rights`, { userId: removed, rights: [rights("CanReadAs", company)] });
const ofBusy = await user("busy-reader", [rights("CanReadAs", busy)]);
const vendorOnly = await user("vendor-reader", [rights("CanReadAs", vendor)]);
const actor = await user("actor", [rights("CanReadAs", company), rights("CanActAs", company)]);
// the participant caps a token's life (a 600-second token is refused): these last 240 seconds, so run the cases at once
const token = (u: string) => { const p = join(OUT, `canton-${u}.jwt`); writeFileSync(p, testToken(SECRET, u), { mode: 0o600 }); return p; };

const synchronizer = (await admin.get(`/v2/state/connected-synchronizers?party=${encodeURIComponent(company)}`)).connectedSynchronizers[0].synchronizerId as string;
const net = networkOf(synchronizer), account = `${net}:${caip(company)}`, asset = `${net}/cip56:${caip(issuer)}/USD`;
const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + "Z";
const fp = (p: string) => "sha256:" + createHash("sha256").update(readFileSync(p)).digest("hex");
const request = (id: string, material: string, reader: string, account_ = account) => ({
    version: "read-request/0", action: "read", material, period: { from: iso(began), until: iso(Date.now() + 3600_000) }, endpoints: [BASE], settings: {},
    grant: { version: "read-grant/0", id: `urn:uuid:canton-${id}`, family: "observer", method: "canton-read-as", account: account_, assets: [asset],
        reader: `${net}:${caip(reader)}`, material: { kind: "the reader user's token", fingerprint: fp(material), held_by: "the test" },
        from: iso(began), revocable: "network", issued_by: account_, issued_at: iso(began) },
});
const cases = [
    { name: "the company's month, read as its reader", request: request("month", token(reader), reader),
      expect: { movements: [["received", "1000.0000000000"], ["paid", "-250.0000000000"], ["received", "50.0000000000"], ["received", "40.0000000000"], ["received", "60.0000000000"], ["received", "5.0000000000"], ["paid", "-5.0000000000"]], parties: ["hidden", vendor, customer, customer, another, "hidden", "hidden"], references: ["", "", "Invoice INV-1041", "INV-1042", "INV-1043", "", ""], closing: "900.0000000000" } },
    { name: "a party with more transactions, and more holdings, than the participant gives at once", request: request("busy", token(ofBusy), ofBusy, `${net}:${caip(busy)}`),
      expect: { movements: Array.from({ length: RECEIPTS }, () => ["received", "1.0000000000"]), closing: `${RECEIPTS}.0000000000` } },
    { name: "a reader whose right the operator removed", request: request("removed", token(removed), removed), expect: { error: "access-refused" } },
    { name: "a reader of the vendor only, asking for the company", request: request("vendor-only", token(vendorOnly), vendorOnly), expect: { error: "access-refused" } },
    { name: "a user that can act for the company", request: request("actor", token(actor), actor), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "canton", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
