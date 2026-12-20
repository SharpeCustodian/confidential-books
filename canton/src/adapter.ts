/* The Canton adapter (spec/adapter.md): a party's CIP-56 token holdings (USDCx and every token on the standard), read as
   a READER user the party's participant operator granted CanReadAs(party) and nothing else (canton-read-as).

   The grant names the party (canton:<network>:<party, percent-encoded>) and the instrument in its assets
   (canton:<network>/cip56:<admin, percent-encoded>/<id>). The material is the reader user's token from the participant's
   identity provider. Before anything is read, the participant is asked what that user may do: a user that can act for
   any party, or administer, can submit, and is refused as material; one with no right to read the party has none (it was
   never given, or the operator removed it: access-refused). The endpoint is the participant's JSON Ledger API.
   How each amount is read: read.ts. */
import { AdapterError, isoSecond, materialText, reason, serve, type ReadRequest } from "../../core/adapter.js";
import { cut } from "../../core/ledger.js";
import { units } from "../../core/spec.js";
import { Ledger, LedgerError } from "./ledger.js";
import { REASON, balancesAt, readCanton, uncaip } from "./read.js";

type Right = { kind: Record<string, { value?: { party?: string } }> };

async function read(req: ReadRequest) {
    const g = req.grant;
    if (!g.account) throw new AdapterError("request-invalid", "the grant names the party it reads");
    const m = /^(canton:[-_a-zA-Z0-9]{1,32}):(.+)$/.exec(g.account);
    if (!m) throw new AdapterError("request-invalid", `${g.account} is not a Canton party (canton:<network>:<party, percent-encoded>)`);
    const [, network, encoded] = m, party = uncaip(encoded);
    const asset = g.assets?.length === 1 ? new RegExp(`^${network}/cip56:([-.%a-zA-Z0-9]+)/([-.%a-zA-Z0-9]+)$`).exec(g.assets[0]) : null;
    if (!asset) throw new AdapterError("request-invalid", `name one instrument in the grant's assets, as ${network}/cip56:<admin>/<id>`);
    const instrument = `${uncaip(asset[1])}/${uncaip(asset[2])}`;

    // the reader's token, and what the participant lets its user do
    const ledger = new Ledger(req.endpoints[0].replace(/\/$/, ""), materialText(req));
    const failed = (e: unknown): never => {
        if (e instanceof LedgerError && [401, 403].includes(e.status)) throw new AdapterError("access-refused", "the participant refuses this token");
        throw new AdapterError("endpoint-failed", reason(e));
    };
    const user = (await ledger.get("/v2/authenticated-user").catch(failed)).user?.id as string;
    const rights: Right[] = (await ledger.get(`/v2/users/${encodeURIComponent(user)}/rights`).catch(failed)).rights ?? [];
    const kinds = rights.map(r => Object.keys(r.kind)[0]);
    if (kinds.some(k => k === "CanActAs" || k === "CanExecuteAs" || k === "CanExecuteAsAnyParty" || k === "ParticipantAdmin" || k === "IdentityProviderAdmin"))
        throw new AdapterError("material-refused", "this token's user can act or administer on the participant: give a reader's token, which can only read");
    if (!rights.some(r => r.kind.CanReadAsAnyParty || r.kind.CanReadAs?.value?.party === party))
        throw new AdapterError("access-refused", "this token's user has no right to read the party (never given, or removed by the operator)");

    // the party's whole history the participant keeps, then the period cut from it. A participant that has pruned its past
    // shows nothing from before: the history then begins at the first transaction it still shows, and the read says so
    const tip = isoSecond(Date.now() / 1000 | 0), end = Number((await ledger.get("/v2/state/ledger-end").catch(failed)).offset);
    const pruned = Number((await ledger.get("/v2/state/latest-pruned-offsets").catch(failed)).participantPrunedUpToInclusive ?? 0);
    const r = await readCanton({ grant: g.id, ledger, party, network, fromOffset: pruned, toOffset: end }).catch(failed);
    // the instrument's movements on the grant's network, under the grant's own spelling of its ids (compared decoded)
    const decoded = (id: string) => { const [admin, name] = id.split("/cip56:")[1].split("/"); return `${uncaip(admin)}/${uncaip(name)}`; };
    const history = r.movements.filter(x => decoded(x.asset) === instrument).map(x => ({ ...x, account: g.account!, asset: g.assets![0] }));
    // what the participant's own snapshots hold, where the history begins and where it ends
    const [start, held] = (await Promise.all([pruned, end].map(at => balancesAt(ledger, party, network, at).catch(failed)))).map(b => units(b.get(instrument) ?? 0n, 10)), strange = r.unsigned.get(instrument);
    const notes = strange ? [`${strange} contracts say they are the party's holdings of this token, and the token's administrator did not sign them: they are not it, and are not counted`] : [];
    return { ...cut(history, req, { asset: g.assets![0], start, held, tip, from: pruned > 0 ? r.first ?? tip : undefined }), notes };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, async receive(req) {
    return { to: uncaip(req.grant.account!.split(":")[2]), carry: { in: "note", value: req.reference,
        how: `The note is the transfer's reason (its metadata ${REASON}): the reason or description field of a Canton wallet. The parties to the transfer see it, and the token's issuer.` } };
} });
