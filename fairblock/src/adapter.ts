/* The Fairblock adapter (spec/adapter.md): an account's confidential balance of one token in Fairblock's Stabletrust contract
   (its ConfidentialMirror), where balances and the amounts of transfers are encrypted (homomorphic ElGamal, in the contract's
   own scale of two decimals) and who paid whom, and every deposit and withdrawal, are public. Each operation is asked for in one
   transaction and carried out by Fairblock's network (FairyRing) in a later one: the second says whether it went through, and
   carries the balances after it, encrypted.

   It is read with the account's homomorphic key, which the wallet derives from one signature (Fairblock's "DeriveElGamalKey"):
   it opens the account's balances and the amounts sent to and from it, and signs nothing; the wallet's own key, which can spend,
   is refused. The account's public key is on the contract, and the material is refused unless it is that key's own.

   Every amount is read twice: a transfer's own amount, which its proof encrypts to each side, opened; a deposit's and a
   withdrawal's, which are public; and the step each made in the account's encrypted balance. The grant names the account and the
   asset (eip155:<chain>/fblock:<contract>/<token>). Endpoints: two EVM endpoints of the chain. */
import { readFileSync } from "node:fs";
import { AbiCoder, Interface, getAddress } from "ethers";
import { AdapterError, materialText, serve, type Balance, type NetworkFee, type ReadRequest } from "../../core/adapter.js";
import { endpoints, type Evm, type Log } from "../../core/endpoint.js";
import { blocksFor, logsIn, topicOf } from "../../core/evm.js";
import { checkReads, units, type Movement, type Read } from "../../core/spec.js";

// Fairblock's own WASM, from its SDK (@fairblock/stabletrust, pinned): it opens a ciphertext, and reads the amount a transfer's
// proof encrypts to each side
const PKG = new URL("../node_modules/@fairblock/stabletrust/pkg/", import.meta.url).pathname;
const wasm = await import(PKG + "confidential_transfer_proof_generation.js") as { initSync(o: { module: Buffer }): void; decrypt_ciphertext(c: string, k: string): string; decode_transfer_proof(p: string, side: number): string; encrypt_amount(n: bigint, publicKey: string): string };
wasm.initSync({ module: readFileSync(PKG + "confidential_transfer_proof_generation_bg.wasm") });

/** Fairblock's contract on each chain (its SDK, constants.js). */
const CONTRACTS: Record<number, string> = {
    1: "0xa9661635cc97756190973Ef281d4529693EcAcD0", 42161: "0xCAA6384D5Ac8b9111D482dd676BB890f2b6e9513", 8453: "0xF90a80eef61e934CF20E5B4fa48FBe9F5fB58aED",
    84532: "0xb6cdAE7ccfEE03e351694c63436D5c5c073aEF84", 11155111: "0x5A061604A1d94f4fa9939544707f6B200d6bB5cf", 421614: "0x147C6D8cA1a4784Ed76d98b0E3CcA41C38a49A5f",
};
const MIRROR = new Interface([
    "event CreateAccountRequested(address indexed ownerAddr, uint256 indexed txId, bytes elgamalPubkey)",
    "event CreateAccountProcessed(address indexed ownerAddr, uint256 indexed txId, bool ok, uint8 code, bytes elgamalPubkey)",
    "event ApplyPendingRequested(address indexed ownerAddr, uint256 indexed txId)",
    "event DepositRequested(address indexed ownerAddr, uint256 indexed txId, address indexed token, uint256 plainAmount, bytes availableC1, bytes availableC2)",
    "event DepositProcessed(address indexed ownerAddr, uint256 indexed txId, bool ok, uint8 code, address token, bytes newAvailC1, bytes newAvailC2, uint64 pendingCreditCounter)",
    "event TransferRequested(address indexed sender, address indexed recipient, uint256 indexed txId, address token, bytes proof, bytes senderPubkey, bytes recipientPubkey, bytes senderCurrC1, bytes senderCurrC2, bool offchainZKP)",
    "event TransferProcessed(address indexed sender, address indexed recipient, uint256 indexed txId, bool ok, uint8 code, address token, bytes senderNewAvailC1, bytes senderNewAvailC2, bytes recipientNewPendingC1, bytes recipientNewPendingC2, uint64 senderPendingCreditCounter, uint64 recipientPendingCreditCounter)",
    "event ApplyPendingProcessed(address indexed ownerAddr, uint256 indexed txId, bool ok, uint8 code, address[] tokens, bytes[] newAvailC1, bytes[] newAvailC2, uint64 pendingCreditCounter)",
    "event WithdrawRequested(address indexed ownerAddr, uint256 indexed txId, address token, uint256 plainAmount, bytes proof, bytes userPubkey, bytes userCurrC1, bytes userCurrC2, bool offchainZKP)",
    "event WithdrawProcessed(address indexed ownerAddr, uint256 indexed txId, bool ok, uint8 code, address token, uint256 plainAmount, bytes newAvailC1, bytes newAvailC2, uint64 pendingCreditCounter)",
    "function getAccountCore(address) view returns ((bool exists, bool finalized, bool pendingAction, uint256 txId, bytes elgamalPubkey, uint64 pendingCreditCounter))",
    "function getAvailable(address,address) view returns (bytes c1, bytes c2)",
    "function getPending(address,address) view returns (bytes c1, bytes c2)",
]);
const DECIMALS = 2;   // the contract keeps every amount in hundredths of the token
/** What Fairblock's own software opens: a discrete log of 32 bits, in hundredths. */
const MOST = "42,949,672.95";
const host = (url: string) => { try { return new URL(url).host; } catch { return "the endpoint"; } };

/** A ciphertext (two points, or the 64 bytes together in base64) opened with the key: null where it does not open. */
function opened(key: string, c: string | [string, string]): bigint | null {
    const b64 = typeof c === "string" ? c : Buffer.concat([Buffer.from(c[0].slice(2), "hex"), Buffer.from(c[1].slice(2), "hex")]).toString("base64");
    if (typeof c !== "string" && c[0] === "0x" && c[1] === "0x") return 0n;     // never set: nothing held
    try { return BigInt((JSON.parse(wasm.decrypt_ciphertext(b64, key)) as { decrypted_amount: number }).decrypted_amount); } catch { return null; }   // the key is checked first: a value that does not open is above what the software opens
}
/** The amount a transfer's proof encrypts to one side (0 the sender, 1 the recipient), opened with that side's key. */
function transferAmount(key: string, proof: string, side: 0 | 1): bigint | null {
    try {
        const [, validity] = AbiCoder.defaultAbiCoder().decode(["bytes", "bytes", "bytes"], proof) as unknown as [string, string, string];
        const r = JSON.parse(wasm.decode_transfer_proof(Buffer.from(validity.slice(2), "hex").toString("utf8"), side)) as { success: boolean; transfer_amount_ciphertext?: string };
        return r.success && r.transfer_amount_ciphertext ? opened(key, r.transfer_amount_ciphertext) : null;
    } catch { return null; }
}

function setup(req: ReadRequest) {
    const g = req.grant, [ns, chainRef, accountRaw] = (g.account ?? "").split(":"), chainId = Number(chainRef);
    if (ns !== "eip155" || !/^0x[0-9a-fA-F]{40}$/.test(accountRaw ?? "")) throw new AdapterError("request-invalid", "the grant must name the account, as eip155:<chain>:<address>");
    const m = g.assets?.length === 1 ? new RegExp(`^eip155:${chainRef}/fblock:(0x[0-9a-fA-F]{40})/(0x[0-9a-fA-F]{40})$`).exec(g.assets[0]) : null;
    if (!m) throw new AdapterError("request-invalid", `name one asset in the grant's assets, as eip155:${chainRef}/fblock:<contract>/<token>`);
    const contract = getAddress(m[1]), token = getAddress(m[2]);
    if (CONTRACTS[chainId] && getAddress(CONTRACTS[chainId]) !== contract && !req.settings?.contract)
        throw new AdapterError("request-invalid", `Fairblock's contract on eip155:${chainId} is ${CONTRACTS[chainId]}; the grant names ${contract} (the setting "contract" allows another)`);
    // the material: the account's homomorphic key, its public key and secret, 64 bytes in base64. A wallet's key or phrase is refused
    const text = materialText(req).trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(text)) throw new AdapterError("material-refused", "the material is a wallet's private key, which can spend: give the account's homomorphic key, which its wallet derives from a signature");
    if (/^[a-z]+(\s+[a-z]+){11,23}$/.test(text)) throw new AdapterError("material-refused", "the material is a recovery phrase, which can spend: give the account's homomorphic key");
    const bytes = /^[A-Za-z0-9+/]{86}==$/.test(text) ? Buffer.from(text, "base64") : null;
    if (!bytes || bytes.length !== 64) throw new AdapterError("material-refused", "the material is not a homomorphic key: 64 bytes (its public key and its secret), in base64");
    // the secret held to the public half, with Fairblock's own software: an amount encrypted to the one must open with the other
    try {
        const c = (JSON.parse(wasm.encrypt_amount(4242n, bytes.subarray(0, 32).toString("base64"))) as { ciphertext: string }).ciphertext;
        if (opened(text, c) !== 4242n) throw new Error();
    } catch { throw new AdapterError("material-refused", "the material is not a homomorphic key: its secret does not open what is encrypted to its public key"); }
    return { g, chainId, account: getAddress(accountRaw), contract, token, key: text, publicKey: "0x" + bytes.subarray(0, 32).toString("hex") };
}
type Setup = ReturnType<typeof setup>;

/** The account's public key on the contract, against the material's: null where the account has none. */
async function keyed(s: Setup, a: Evm): Promise<boolean> {
    const core = await a.ask<{ exists: boolean; elgamalPubkey: string }>(MIRROR, s.contract, "getAccountCore", [s.account]);
    if (!core?.exists) return false;
    if (core.elgamalPubkey.toLowerCase() !== s.publicKey) throw new AdapterError("material-refused", "the material is not this account's key: the account's public key on the contract is another");
    return true;
}

async function read(req: ReadRequest) {
    const s = setup(req), both = await endpoints(req, s.chainId), [a, b] = both, span = await blocksFor(req, a);
    const notes: string[] = [], problems: string[] = [], u = (n: bigint) => units(n, DECIMALS);
    if (!(await keyed(s, a))) {
        notes.push("the account has no confidential account on the contract: there is nothing to read, and the material could not be checked against it");
        return { movements: [], balances: [{ account: s.g.account!, asset: s.g.assets![0], opening: u(0n), closing: u(0n) }], covered: span.covered, notes, problems };
    }

    // the account's balances just before the period, from the contract's state there (at the second endpoint): the opening, and
    // where the replay of the period's events begins
    const before = span.first - 1;
    const stateAt = async (fn: "getAvailable" | "getPending", at = before) => {
        const c = await b.ask<[string, string]>(MIRROR, s.contract, fn, [s.account, s.token], at).catch(e => {
            if (e instanceof AdapterError && e.code === "period-unavailable") throw e;
            if (/prun|missing trie|state.*(not available|unavailable)|header not found/i.test(String((e as Error).message))) throw new AdapterError("period-unavailable", `${b.host} keeps no state as old as block ${at}, where the period's balance is read: read the period with an endpoint that does (an archive node)`);
            throw e;
        });
        return c ? opened(s.key, [c[0], c[1]]) : 0n;
    };
    const [avail0, pend0] = await Promise.all([stateAt("getAvailable"), stateAt("getPending")]);
    if (avail0 === null || pend0 === null) throw new AdapterError("period-unavailable", `the account's balance before the period does not open: it is above what Fairblock's own software opens (${MOST}), and the period cannot be read from it`);

    // every event of the contract in the period that names the account, first (as owner or sender) or second (as recipient)
    const own = topicOf(s.account), of = (topics: (string | null)[], from = span.first, to = span.last) => logsIn((fromBlock, toBlock) => a.getLogs({ address: s.contract, topics, fromBlock, toBlock }), from, to);
    const logs = [...await of([null, own]), ...(await of([null, null, own])).filter(l => l.topics[1].toLowerCase() !== own)].sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
    const parse = (l: Log) => { try { return MIRROR.parseLog(l); } catch { return null; } };
    const parsed = logs.map(l => ({ l, e: parse(l) })).filter(x => x.e) as { l: Log; e: NonNullable<ReturnType<Interface["parseLog"]>> }[];
    // a request is known by who asked and its number, which counts each account's requests on its own
    const asker = (e: { args: Record<string, unknown> }) => getAddress(String(e.args.sender ?? e.args.ownerAddr));
    const keyOf = (kind: string, e: { args: Record<string, unknown> }) => `${kind}:${asker(e)}:${e.args.txId}`;
    const requested = new Map(parsed.filter(x => x.e.name.endsWith("Requested")).map(x => [keyOf(x.e.name.replace("Requested", ""), x.e), x]));
    // a request made before the period and carried out in it: found by who asked and its id, in the day before the period (Fairblock's
    // network carries a request out within seconds)
    const blockTime = async (n: number) => Date.parse(await a.timeOf(n)) / 1000, sample = Math.max(0, span.first - 10_000);
    const perSecond = (span.first - sample) / Math.max(1, (await blockTime(span.first)) - (await blockTime(sample)));
    const dayBack = Math.max(0, span.first - Math.ceil(perSecond * 86_400));
    for (const { e } of parsed.filter(x => (x.e.name === "DepositProcessed" || x.e.name === "TransferProcessed") && !requested.has(keyOf(x.e.name.replace("Processed", ""), x.e)))) {
        const kind = e.name.replace("Processed", ""), event = MIRROR.getEvent(`${kind}Requested`)!, id = "0x" + BigInt(e.args.txId).toString(16).padStart(64, "0");
        const where = kind === "Transfer" ? [event.topicHash, topicOf(asker(e)), null, id] : [event.topicHash, topicOf(asker(e)), id];
        let found: { l: Log; e: ReturnType<typeof parse> } | undefined;
        for (let to = span.first - 1; !found && to >= dayBack; to -= 50_000) found = (await of(where, Math.max(dayBack, to - 49_999), to)).map(l => ({ l, e: parse(l) })).find(x => x.e);
        if (found) requested.set(keyOf(kind, e), found as never);
    }

    const movements: Movement[] = [], fees: NetworkFee[] = [];
    let avail = avail0, pend = pend0, opening: bigint | undefined = avail0 + pend0, closing: bigint | undefined, first: number | undefined, last: number | undefined;
    for (const { l, e } of parsed.filter(x => x.e.name.endsWith("Processed"))) {
        const kind = e.name.replace("Processed", ""), ask = requested.get(keyOf(kind, e)), block = l.blockNumber;
        const inside = block >= span.first && block <= span.last, time = await a.timeOf(block);
        if (opening === undefined && block >= span.first) opening = avail + pend;
        if (closing === undefined && block > span.last) closing = avail + pend;
        if (!e.args.ok || kind === "CreateAccount") continue;                       // what did not go through moved nothing
        const token = kind === "ApplyPending" ? null : getAddress(e.args.token);
        if (token && token !== s.token) continue;
        const read = (what: string, amount: bigint, how: string): Read => ({ what, how, amount: u(amount), source: a.host });
        const unasked = ask ? undefined : "its request was not found in the day before the period: the amount is the step in the balance alone";
        const follows = (which: string, now: bigint | null, expected: bigint) => {
            if (now !== null && now !== expected && !inside) problems.push(`COULD NOT CONFIRM: in block ${block} the account's ${which} balance is ${u(now)}, and the movements before it make ${u(expected)}: one between them is not among the contract's events the endpoint gave`);
        };
        const push = (movement: Movement["movement"], party: string, amount: bigint | null, reads: Read[], visibility: "public" | "private") => {
            if (!inside) return;
            movements.push({ version: "movement/2", network: `eip155:${s.chainId}`, rail: "fairblock", family: "decrypt", account: s.g.account!, asset: s.g.assets![0], time_utc: time,
                block: String(block), transaction: l.transactionHash, movement, visibility, party, amount: u(amount ?? 0n), balance_after: u(avail + pend), matched: "-", grant: s.g.id,
                reads: amount === null ? [] : reads, checks: amount === null ? `COULD NOT READ: the amount does not open: it is above what Fairblock's own software opens (${MOST})` : checkReads(reads, unasked) });
            first = Math.min(first ?? block, block); last = Math.max(last ?? 0, block);
        };
        if (kind === "Deposit") {
            const before = avail, now = opened(s.key, [e.args.newAvailC1, e.args.newAvailC2]), stated = ask ? BigInt(ask.e.args.plainAmount) : null;
            const amount = stated ?? (now === null ? null : now - before);
            if (amount !== null) follows("available", now, before + amount);
            avail = now ?? before + (amount ?? 0n);
            push("public to private", "", amount, [...(stated !== null ? [read("the deposit, which is public", stated, "the request's event")] : []), ...(now !== null ? [read("what it added to the available balance", now - before, "the account's encrypted balance after it, opened with its key")] : [])], "public");
        } else if (kind === "Withdraw") {
            const amount = BigInt(e.args.plainAmount), before = avail, now = opened(s.key, [e.args.newAvailC1, e.args.newAvailC2]);
            follows("available", now, before - amount);
            avail = now ?? before - amount;
            push("private to public", "", -amount, [read("the withdrawal, which is public", -amount, "the event"), ...(now !== null ? [read("what it took from the available balance", now - before, "the account's encrypted balance after it, opened with its key")] : [])], "public");
        } else if (kind === "Transfer") {
            const from = getAddress(e.args.sender), to = getAddress(e.args.recipient), proof = ask?.e.args.proof as string | undefined;
            if (from === s.account) {
                const before = avail, now = opened(s.key, [e.args.senderNewAvailC1, e.args.senderNewAvailC2]);
                const amount = proof ? transferAmount(s.key, proof, 0) : now === null ? null : before - now;
                if (amount !== null) follows("available", now, before - amount);
                avail = now ?? (amount === null ? before : before - amount);
                if (to !== s.account) push("paid", to, amount === null ? null : -amount, [...(proof ? [read("the transfer, opened from what its proof encrypts to the sender", -(amount ?? 0n), "the request's proof, opened with the account's key")] : []), ...(now !== null ? [read("what it took from the available balance", now - before, "the account's encrypted balance after it, opened with its key")] : [])], "private");
            }
            if (to === s.account) {
                const before = pend, now = opened(s.key, [e.args.recipientNewPendingC1, e.args.recipientNewPendingC2]);
                const amount = proof ? transferAmount(s.key, proof, 1) : now === null ? null : now - before;
                if (amount !== null) follows("pending", now, before + amount);
                pend = now ?? (amount === null ? before : before + amount);
                if (from !== s.account) push("received", from, amount, [...(proof ? [read("the transfer, opened from what its proof encrypts to the recipient", amount ?? 0n, "the request's proof, opened with the account's key")] : []), ...(now !== null ? [read("what it added to the pending balance", now - before, "the account's encrypted pending balance after it, opened with its key")] : [])], "private");
            }
        } else if (kind === "ApplyPending") {
            const i = (e.args.tokens as string[]).findIndex(t => getAddress(t) === s.token);
            if (i < 0) continue;
            const now = opened(s.key, [e.args.newAvailC1[i], e.args.newAvailC2[i]]), expected = avail + pend;
            if (now !== null && now !== expected) problems.push(`COULD NOT CONFIRM: in block ${block} the account's pending balance was moved to its available one, which is ${u(now)}; the movements before it make ${u(expected)}`);
            avail = now ?? expected; pend = 0n;
        }
    }
    opening ??= avail + pend; closing ??= avail + pend;
    // the fees: of every request of the account's own in the period (an account opened, a deposit, a transfer, a withdrawal, the pending
    // balance moved, whether or not it went through), the gas and what was sent with it, Fairblock's own fee
    if (req.fees) for (const { l, e } of parsed.filter(x => x.e.name.endsWith("Requested") && asker(x.e) === s.account)) {
        const r = await a.receipt(l.transactionHash);
        if (getAddress(r.from) !== s.account || fees.some(f => f.transaction === l.transactionHash)) continue;
        const value = BigInt((await a.send<{ value: string } | null>("eth_getTransactionByHash", [l.transactionHash]))?.value ?? 0);
        fees.push({ time_utc: await a.timeOf(l.blockNumber), transaction: l.transactionHash, asset: `eip155:${s.chainId}/slip44:60`, amount: units(r.fee + value, 18) });
    }
    if (req.fees) notes.push("the fees are those of the account's requests that reached the contract; a transaction of the account's that failed before it asked anything is not among them");

    // the tie-out: the opening and the period's movements add up to the account's balance on the contract at the period's last block,
    // available and pending, opened with the key
    const [endA, endP] = await Promise.all([stateAt("getAvailable", span.last), stateAt("getPending", span.last)]);
    if (endA === null || endP === null) problems.push(`COULD NOT READ: the account's balance on the contract at block ${span.last} does not open: it is above what Fairblock's own software opens (${MOST})`);
    else if (endA + endP !== avail + pend) problems.push(`NOT SEEN IN THE BALANCE: the account's movements add up to ${u(avail + pend)}, and its balance on the contract at block ${span.last} holds ${u(endA + endP)} (${u(endA)} available, ${u(endP)} pending)`);
    notes.push(`amounts are in the contract's own scale, hundredths of the token; each operation is booked in the block where Fairblock's network carried it out`);
    const balances: Balance[] = [{ account: s.g.account!, asset: s.g.assets![0], opening: u(opening), closing: u(closing) }];
    return { movements, balances, covered: { ...span.covered, ...(first !== undefined ? { first: String(first), last: String(last) } : {}) }, notes, problems, ...(req.fees ? { fees } : {}) };
}

async function check(req: ReadRequest) {
    const s = setup(req), [a] = await endpoints(req, s.chainId);
    const live = await keyed(s, a);
    return { live, until: null, how: live ? "a homomorphic key cannot be withdrawn: it reads for as long as the account keeps it" : "the account has no confidential account on the contract: nothing to read, and the key cannot be checked against it" };
}

await serve(new URL("../adapter.json", import.meta.url), { read, check });
