/* The COTI adapter (spec/adapter.md): an account of a COTI private token (PrivateERC20 on the gcEVM). Two methods, one
   rule: an AES key belongs to an address, and it reads the account while that address is the account's encryption
   address (the address its amounts are encrypted to).

   coti-aes-key             the account's own AES key: it reads while the account is its own encryption address (by
                            default; and again after it takes the address back).
   coti-encryption-address  the reader's own AES key, after the account named the reader with setAccountEncryptionAddress:
                            it reads from then until the account names another (forward: the past stays the reader's).

   The grant names the account, the token in its assets (eip155:<chain>/perc20:<contract>), and for the second method
   its reader. The material is the AES key (hex). COTI's ciphertexts carry no integrity check, so the key is tried
   against the account's side of its transfers in its time, each encrypted to the address it held then: one that opens
   none of them is refused. The token's AccountEncryptionAddressSet events give the times. Endpoints: the first reads the transfers, the second (if given)
   the balances. */
import { ZeroAddress, getAddress } from "ethers";
import { AdapterError, materialText, serve, type ReadRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { addressOf, blocksFor, endOf, logsIn, topicOf } from "../../core/evm.js";
import { units } from "../../core/spec.js";
import { TOKEN, openCt, readCoti, transfersOf } from "./read.js";

async function read(req: ReadRequest) {
    const g = req.grant, delegated = g.method === "coti-encryption-address";
    if (!g.account) throw new AdapterError("request-invalid", "the grant names the account it reads");
    const [, chainRef, accountRaw] = g.account.split(":");
    const m = g.assets?.length === 1 ? new RegExp(`^eip155:${chainRef}/perc20:(0x[0-9a-fA-F]{40})$`).exec(g.assets[0]) : null;
    if (!m) throw new AdapterError("request-invalid", `name the private token in the grant's assets, as eip155:${chainRef}/perc20:<contract>`);
    if (delegated && !g.reader) throw new AdapterError("request-invalid", "an encryption-address grant names its reader");
    const account = getAddress(accountRaw), token = getAddress(m[1]);
    const holder = delegated ? getAddress(g.reader!.split(":")[2]) : account;     // the address the key belongs to
    const key = materialText(req);
    if (!/^(0x)?[0-9a-fA-F]{32}$/.test(key)) throw new AdapterError("material-refused", "the material is not an AES key (32 hex digits)");

    const both = await endpoints(req, Number(chainRef)), [a] = both, span = await blocksFor(req, a);

    // when the holder was the account's encryption address: the token's own record of each change (unset is the account)
    const earliest = await a.deployedAt(token, span.last), changed = TOKEN.getEvent("AccountEncryptionAddressSet")!.topicHash;
    const sets = await logsIn((fromBlock, toBlock) => a.getLogs({ address: token, topics: [changed, topicOf(account)], fromBlock, toBlock }), earliest, span.last);
    const windows: { from: number; until: number | null }[] = [];
    let current = account;
    if (current === holder) windows.push({ from: earliest, until: null });
    for (const l of sets) {
        const next = getAddress(addressOf(l.topics[2])), now = next === ZeroAddress ? account : next;
        if (current === holder && now !== holder) windows.at(-1)!.until = l.blockNumber;
        if (current !== holder && now === holder) windows.push({ from: l.blockNumber, until: null });
        current = now;
    }
    const when = (block: number) => a.timeOf(block);
    if (!windows.length) throw new AdapterError("material-refused", delegated ? "the account never named this reader its encryption address" : "the account's amounts have never been encrypted to itself");
    const w = windows.find(x => x.from <= span.last && (x.until === null || x.until > span.first));
    if (!w) {
        const times = (await Promise.all(windows.map(async x => `${await when(x.from)} to ${x.until === null ? "now" : await when(x.until)}`))).join(", ");
        return { movements: [], balances: [], notes: [], covered: { from: req.period.from, until: req.period.from,
            stopped: `${delegated ? "the reader" : "the account"} was not the account's encryption address in the period (it was from ${times})` } };
    }
    // before the window, the account's amounts were encrypted to another address: the read begins after its last transfer then
    const stopped = w.until !== null && w.until <= span.last, last = stopped ? w.until! - 1 : span.last;
    const transfers = await transfersOf(a, token, account, span.first, last), mine = transfers.filter(t => t.block >= w.from);
    const first = mine.length < transfers.length ? w.from : span.first;

    // the key against the account's side of its transfers in the holder's time
    if (mine.length && !mine.some(t => openCt(t.from === account ? t.sent : t.received, key) !== null))
        throw new AdapterError("material-refused", `this key opens none of the account's amounts while ${delegated ? "the reader" : "the account"} was its encryption address`);

    const r = await readCoti({ endpoints: both, network: `eip155:${chainRef}`, asset: g.assets![0], token, account, aesKey: key, transfers: mine, first, last, grant: g.id });
    const notes: string[] = [];
    const balances = r.opening === null || r.closing === null ? [] : [{ account: g.account, asset: g.assets![0], opening: units(r.opening, r.decimals), closing: units(r.closing, r.decimals) }];
    if (!balances.length) notes.push(`the ${r.opening === null ? "opening" : "closing"} balance was encrypted to another address: it does not open with this key`);
    const covered = {
        from: first === span.first ? span.covered.from : await when(first),
        until: stopped ? last < first ? await when(first) : await endOf(a, last) : span.covered.until,
        first: String(first), last: String(last), ...(span.covered.final ? { final: span.covered.final } : {}),
        ...(stopped ? { stopped: `the account named another encryption address at ${await when(w.until!)}: what came after is encrypted to it` } : {}),
    };
    return { movements: r.movements, balances, covered, notes };
}

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read });
