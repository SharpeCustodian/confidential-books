/* The Bubble adapter (spec/adapter.md): an account of a private token on Soda Labs' Bubble (PrivateERC20Contract256), where
   balances and the amounts of private transfers are kept as encrypted handles that Bubble's MPC network computes on.

   It reads as the account's viewer: the owner gives the reader's address a view permission on Bubble's access list (GCACL:
   for all its values, or for one token's, until a date it sets) and can take it back there; from then the reader reads
   nothing, the past included. The material is the reader's own key, which signs the reader's requests and holds nothing of the
   account's; the account's own key, which can spend, is refused.

   Each read the reader takes its AES key from Bubble (onboarding: an RSA key made for the run, the reader's signature, the two
   key shares the evaluators send back, checked against their signers on the chain), asks Bubble to encrypt each value to it on
   the account's behalf (EncryptToUser with the account as owner), checks the evaluators' signatures over every answer, and
   opens it locally. Every movement is read twice: its own amount (a private transfer's handle, opened; a shield's, a public
   transfer's and an unshield's amount, which are public) and the step in the account's encrypted balance across its block.

   The grant names the account, the token in its assets (eip155:<chain>/perc20:<contract>) and the reader. Endpoints: two EVM
   endpoints of the chain; Bubble's proxy for the chain's environment is the network's own service (the setting `proxy`). */
import { Wallet, getAddress } from "ethers";
import { AdapterError, materialText, serve, type ReadRequest } from "../../core/adapter.js";
import { endpoints, type Evm } from "../../core/endpoint.js";
import { blocksFor, logsIn, topicOf } from "../../core/evm.js";
import { Opened, ZERO_HANDLE } from "../../core/erc7984.js";
import { bookMoves, sidesOf } from "../../core/ledger.js";
import { units } from "../../core/spec.js";
import { ACL, CHAINS, TOKEN, ZERO, aesKey, asHandle, bubble, evaluators } from "./bubble.js";

function setup(req: ReadRequest) {
    const g = req.grant;
    if (!g.account) throw new AdapterError("request-invalid", "the grant names the account it reads");
    const [, chainRef, accountRaw] = g.account.split(":"), chainId = Number(chainRef), chain = CHAINS[chainId];
    if (!chain) throw new AdapterError("method-unsupported", `Bubble does not run on eip155:${chainRef}, by what this reader knows of it`);
    const m = g.assets?.length === 1 ? new RegExp(`^eip155:${chainRef}/perc20:(0x[0-9a-fA-F]{40})$`).exec(g.assets[0]) : null;
    if (!m) throw new AdapterError("request-invalid", `name the private token in the grant's assets, as eip155:${chainRef}/perc20:<contract>`);
    const readerRaw = g.reader?.split(":")[2];
    if (!readerRaw || !/^0x[0-9a-fA-F]{40}$/.test(readerRaw)) throw new AdapterError("request-invalid", "the grant names its reader, as eip155:<chain>:<address>");
    const account = getAddress(accountRaw), token = getAddress(m[1]), readerAddress = getAddress(readerRaw);
    let reader: Wallet;
    const text = materialText(req).trim();
    if (/^[a-z]+(\s+[a-z]+){11,23}$/.test(text)) throw new AdapterError("material-refused", "the material is a recovery phrase: give the reader's own key");
    try { reader = new Wallet(text.startsWith("0x") ? text : `0x${text}`); } catch { throw new AdapterError("material-refused", "the material is not a private key"); }
    if (reader.address === account) throw new AdapterError("material-refused", "the material is the account's own key, which can spend: give the key of the reader the account gave view permission");
    if (reader.address !== readerAddress) throw new AdapterError("material-refused", "the material is not the key of the grant's reader");
    const url = String((req.settings?.proxy as string | undefined) ?? chain.proxy);
    return { g, chainId, chain, account, token, reader, url };
}

async function permitted(s: ReturnType<typeof setup>, a: Evm): Promise<boolean> {
    const full = await a.ask<boolean>(ACL, s.chain.acl, "isFullViewPermitted", [s.account, s.reader.address]);
    return full === true || (await a.ask<boolean>(ACL, s.chain.acl, "isContractViewPermitted", [s.account, s.reader.address, s.token])) === true;
}

async function read(req: ReadRequest) {
    const s = setup(req), both = await endpoints(req, s.chainId), [a, b] = both, span = await blocksFor(req, a);
    // the owner's permission, as Bubble's access list holds it now: one taken back reads nothing, the past included
    if (!(await permitted(s, a))) throw new AdapterError("access-refused", "the account has not given this reader view permission on Bubble's access list, or it has ended or been taken back");
    const ev = await evaluators(a, s.chain.verifier), key = await aesKey(s.url, s.reader, ev);
    const opened = new Opened(bubble(s.url, s.chainId, s.reader, s.account, key, ev));

    const earliest = await a.deployedAt(s.token, span.last), first = Math.max(span.first, earliest), last = span.last;
    const decimals = Number(await a.ask<bigint>(TOKEN, s.token, "decimals"));
    const topic = (name: string) => TOKEN.getEvent(name)!.topicHash;
    const logs = (name: string, topics: (string | null)[]) => logsIn((fromBlock, toBlock) => a.getLogs({ address: s.token, topics: [topic(name), ...topics], fromBlock, toBlock }), first, last);
    type T = { block: number; tx: string; from: string; to: string; index: number; handle?: string; value?: bigint; stated?: bigint };
    const parse = (l: { blockNumber: number; transactionHash: string; index: number; topics: string[]; data: string }) => ({ block: l.blockNumber, tx: l.transactionHash, index: l.index, args: TOKEN.parseLog(l)!.args });
    const transfers: T[] = [
        ...(await a.accountLogs(s.token, topic("PrivateTransfer"), s.account, first, last)).map(parse).map(x => ({ block: x.block, tx: x.tx, index: x.index, from: getAddress(x.args.from), to: getAddress(x.args.to), handle: asHandle(x.args.amount) })),
        // a transfer with its amount in public: the token states it whether or not the transfer went through (that is encrypted), so the
        // amount is taken as stated only where the payer itself sent it; one another sent for the payer (transferFrom) is confirmed by
        // the balance alone, or said to be unread
        ...await Promise.all((await a.accountLogs(s.token, topic("Transfer"), s.account, first, last)).map(parse).map(async x => {
            const from = getAddress(x.args._from), sender = getAddress((await a.receipt(x.tx)).from);
            return { block: x.block, tx: x.tx, index: x.index, from, to: getAddress(x.args._to), ...(sender === from ? { value: BigInt(x.args._value) } : { stated: BigInt(x.args._value) }) };
        })),
        // a shield is money in from the account's public balance; an unshield it asked for, money out (to itself, or to the token's master)
        ...(await logs("Shield", [topicOf(s.account)])).map(parse).map(x => ({ block: x.block, tx: x.tx, index: x.index, from: ZERO, to: s.account, value: BigInt(x.args.amount) })),
    ];
    const master = await a.ask<string>(TOKEN, s.token, "master");
    for (const to of new Set([s.account, ...(master && master !== ZERO ? [getAddress(master)] : [])])) for (const l of await logs("UnshieldRequested", [topicOf(to)])) {
        const x = parse(l);
        // the account's own request only: another holder's unshield to the master (where the account is the master) is no movement of this balance
        if (getAddress((await a.receipt(x.tx)).from) !== s.account) continue;
        transfers.push({ block: x.block, tx: x.tx, index: x.index, from: s.account, to: to === s.account ? ZERO : to, value: BigInt(x.args.amount) });
    }
    transfers.sort((x, y) => x.block - y.block || x.index - y.index);
    const anonymous = (await logs("OPRFMinted", [topicOf(s.account)])).length;

    // every value the books need, asked for together: the private amounts, and the balance at every block they need
    const balances = new Map<number, string>();
    for (const n of new Set([first - 1, first, ...transfers.flatMap(t => [t.block - 1, t.block]), last]))
        balances.set(n, n < earliest ? ZERO_HANDLE : asHandle(await b.held<bigint>(TOKEN, s.token, "balanceOf", [s.account], n, 0n)));
    await opened.all([...transfers.flatMap(t => (t.handle ? [t.handle] : [])), ...balances.values()]);

    const network = `eip155:${s.chainId}`, how = "through Bubble, to the reader's key on the account's behalf";
    const moves = await sidesOf(s.account, transfers, async t => (t.handle ? opened.value(t.handle) : t.value ?? null), { mint: "public to private", burn: "private to public" },
        { what: "transfer amount", how: `the transfer's own amount: a private one's handle opened ${how}; a shield's, an unshield's or a public transfer's as the event states it`, source: a.host },
        undefined, t => `the transfer's amount: ${t.handle ? opened.why(t.handle) : t.stated !== undefined ? `the token says ${units(t.stated, decimals)} whether or not it went through, and another than the payer sent it` : "none"}`);
    const r = await bookMoves(moves, {
        record: { network, rail: "bubble", family: "decrypt", account: `${network}:${s.account}`, asset: req.grant.assets![0], grant: req.grant.id },
        decimals, first, last, timeOf: n => a.timeOf(n),
        balanceAt: async n => opened.value(balances.get(n)!), unopened: n => opened.why(balances.get(n)!),
        balance: { how: `the account's encrypted balance, opened ${how},`, source: b.host } });
    // public: a transfer whose amount the token states, a shield and an unshield (their amounts are in the events)
    for (const m of r.movements) if (transfers.some(t => t.tx === m.transaction && (t.value !== undefined || t.stated !== undefined))) m.visibility = "public";
    const notes: string[] = [], problems: string[] = [];
    if (anonymous) problems.push(`COULD NOT READ: the account turned some of this token into ${anonymous} anonymous token(s) (OPRF), which this reader does not follow: what it spends or receives of them is not in these books`);
    const balancesOut = r.opening === null || r.closing === null ? [] : [{ account: `${network}:${s.account}`, asset: req.grant.assets![0], opening: units(r.opening, decimals), closing: units(r.closing, decimals) }];
    if (!balancesOut.length) notes.push(`no balance is stated: the ${r.opening === null ? "opening" : "closing"} one did not open. ${opened.why(balances.get(r.opening === null ? first - 1 : last)!)}`);
    const covered = { ...span.covered, ...(first > span.first ? { from: await a.timeOf(first) } : {}), first: String(first), last: String(last) };
    return { movements: r.movements, balances: balancesOut, covered, notes, problems };
}

async function check(req: ReadRequest) {
    const s = setup(req), [a] = await endpoints(req, s.chainId);
    const live = await permitted(s, a);
    return { live, until: null, how: live ? "the account can take its view permission back on Bubble's access list, or let it end; from then the reader reads nothing, the past included" : "the account has not given this reader view permission, or it has ended or been taken back" };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
