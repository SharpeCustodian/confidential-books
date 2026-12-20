/* The stealth adapter (spec/adapter.md): ERC-5564, Umbra and Fluidkey. A grant and a period in, the owner's movements and
   balances out. The material is the owner's viewing PRIVATE key (hex), which finds and recognises its one-time addresses
   and can spend nothing. The grant's account is the owner: for ERC-5564 and Umbra, the address that published the
   account's keys in the key registry (the reader takes the keys from there and refuses any other viewing key). Fluidkey
   keeps no registry: its material is the viewing private key and, on a second line, the spending PUBLIC key, and the
   account's signed statement over the grant, which names that material by its fingerprint, ties both to the account.
   All of the owner's addresses are found, whenever they were first paid, as one paid before the period can spend in it. The
   assets: ERC-20 tokens (eip155:<chain>/erc20:<token>) for ERC-5564 and Fluidkey; for Umbra, any of its tokens and ETH
   (…/slip44:60), or all of them when the grant names none. */
import { getAddress, hashMessage, verifyMessage } from "ethers";
import { AdapterError, add, materialText, setting, serve, type Balance, type ReadRequest, type Receive, type ReceiveRequest } from "../../core/adapter.js";
import { endpoints } from "../../core/endpoint.js";
import { blocksFor, checkStatement } from "../../core/evm.js";
import { canonical } from "../../core/requests.js";
import { rawUnits, type Grant, type Movement } from "../../core/spec.js";
import { contractLogs, syncLogs } from "../../core/history.js";
import { findFluidkey } from "./fluidkey.js";
import { invoiceAddress, toBytes } from "./keys.js";
import { ANNOUNCER_ADDRESS, allLogs, findErc5564, ownerBooks, tokenBalance, tokenDecimals, transferMoves } from "./read.js";
import { ERC6538, UMBRA_REGISTRY, checkViewingKey, erc6538Keys, umbraKeys } from "./registry.js";
import { ETH, UMBRA, findUmbra, umbraBalance, umbraMoves } from "./umbra.js";

/** What a read and a request to be paid both begin with: the owner, its keys, checked, and the tokens the grant names. */
async function setup(req: { grant: Grant; material: string | null; endpoints: string[]; settings: Record<string, unknown> }) {
    const g = req.grant, method = g.method;
    if (!g.account) throw new AdapterError("request-invalid", "the grant must name the account: the owner");
    const [, chain, owner] = g.account.split(":"), chainId = Number(chain);
    const fluidkey = method === "fluidkey-viewing-key";
    const keys = new RegExp(`^(?:0x)?([0-9a-f]{64})${fluidkey ? "\\s+(?:0x)?(0[23][0-9a-f]{64}|04[0-9a-f]{128})" : ""}$`, "i").exec(materialText(req));
    if (!keys) throw new AdapterError("material-refused", `the material is not a 32-byte viewing private key in hex${fluidkey ? ", then the spending public key on a second line" : ""}`);
    const viewing = toBytes(keys[1]);

    // the assets: tokens (and Umbra's ETH) named in the grant
    const named = (g.assets ?? []).map(a => {
        const m = /^eip155:(\d+)\/(erc20|slip44):(.+)$/.exec(a);
        if (!m || Number(m[1]) !== chainId) throw new AdapterError("request-invalid", `${a} is not a token on eip155:${chainId}`);
        if (m[2] === "slip44" && (m[3] !== "60" || method !== "umbra-viewing-key")) throw new AdapterError("request-invalid", `${a}: only Umbra reads ETH (slip44:60)`);
        return m[2] === "slip44" ? ETH : getAddress(m[3]);
    });
    if (method !== "umbra-viewing-key" && !named.length) throw new AdapterError("request-invalid", "name the tokens in the grant's assets, as eip155:<chain>/erc20:<token>");

    // the spending public key: from the registry the owner published its keys in, or beside the viewing key under its statement
    const [a, b] = await endpoints(req, chainId), umbra = method === "umbra-viewing-key";
    let spending: Uint8Array;
    if (fluidkey) {
        await checkStatement(g, { verifyMessage, hashMessage, call: tx => a.call(tx) });
        spending = toBytes(keys[2]);
    } else {
        const published = umbra ? await umbraKeys(a, setting(req, "registry", UMBRA_REGISTRY), owner) : await erc6538Keys(a, setting(req, "registry", ERC6538), owner);
        checkViewingKey(viewing, published.viewingPublicKey, umbra ? "Umbra's key registry" : "the ERC-6538 registry");
        spending = published.spendingPublicKey;
    }
    return { g, account: g.account, method, chainId, fluidkey, umbra, viewing, spending, named, a, b };
}

async function read(req: ReadRequest) {
    const { g, account, method, chainId, fluidkey, umbra, viewing, spending, named, a, b } = await setup(req);
    const network = `eip155:${chainId}`, span = await blocksFor(req, a), { first, last } = span;
    const movements: Movement[] = [], balances: Balance[] = [];
    if (first > last) return { movements, balances, covered: span.covered };
    const contract = announcedBy(req, method), historyFrom = setting<number | null>(req, "history_from", null);
    const logs = fluidkey ? [] : await contractLogs(a, { ...allLogs(a, network, contract, historyFrom), last, state: req.state });
    const announced = umbra ? findUmbra(logs, viewing, spending) : !fluidkey ? findErc5564(logs, viewing, spending)
        : (await findFluidkey(a, { tokens: named, viewingPrivateKey: viewing, spendingPublicKey: spending, last, gap: Number(setting(req, "gap", 20)) })).map(x => x.safe);

    // and those made for an invoice, which nobody announced
    const invoices = new Map((method === "erc5564-viewing-key" ? req.references ?? [] : []).map(r => [getAddress(invoiceAddress(canonical(r), viewing, spending).stealthAddress), r]));
    const addresses = [...new Set([...announced, ...invoices.keys()])];

    // the tokens: the grant's, or every one Umbra has moved for the owner
    const throughUmbra = umbra ? umbraMoves(logs, addresses, a.host) : [];
    const tokens = named.length ? named : [...new Set(throughUmbra.map(m => m.token))], notes = [`${announced.length} of the owner's addresses found${invoices.size ? `, and looked at the addresses of ${invoices.size} invoices` : ""}`];
    if (method === "erc5564-viewing-key" && !invoices.size) notes.push("an address made for an invoice is announced to no one: what was paid to one is here only if the read is told of the invoice");
    if (!fluidkey && historyFrom !== null) notes.push(`the owner's addresses were looked for from block ${historyFrom}, as asked: one paid only before it would not be seen`);
    for (const token of tokens) {
        const asset = token === ETH ? `eip155:${chainId}/slip44:60` : `eip155:${chainId}/erc20:${token}`;
        const r = await ownerBooks({ a, b, addresses, first, last, decimals: token === ETH ? 18 : await tokenDecimals(a, token),
            record: { network, rail: umbra ? "umbra" : fluidkey ? "fluidkey" : "stealth", account, asset, grant: g.id },
            moves: umbra ? throughUmbra.filter(m => m.token === token && m.block >= first) : await transferMoves(a, token, addresses, first, last),
            ...(umbra ? { balanceAt: umbraBalance(b, contract, token), held: token === ETH ? "the ETH at" : "what Umbra holds for" } : { balanceAt: tokenBalance(b, token), held: "balanceOf" }) });
        // the ETH at the owner's one-time addresses also pays their gas, and can arrive outside Umbra, neither of which is
        // an Umbra event: its movements are read twice, but no balance is stated for it
        if (token === ETH) {
            notes.push("no ETH balance is stated: the addresses' ETH also pays gas and can arrive outside Umbra, which these books do not read");
            for (const m of r.movements) m.balance_after = "";
        } else balances.push({ account, asset, opening: r.opening, closing: r.closing });
        add(movements, r.movements);
    }
    for (const m of movements) { const invoice = m.movement === "received" && m.via && invoices.get(getAddress(m.via.split(":")[2])); if (invoice) m.reference = invoice; }
    // the tokens' movements together, in the blocks' order
    movements.sort((x, y) => Number(x.block) - Number(y.block));
    return { movements, balances, covered: span.covered, notes };
}

/** An invoice's own address, and the link that has a wallet pay it (EIP-681). The announcement is what would let any wallet
    that knows ERC-5564 find the address as the owner's: for the owner to make, or not. */
async function receive(req: ReceiveRequest): Promise<Receive> {
    if (req.grant.method !== "erc5564-viewing-key") throw new AdapterError("request-invalid", `${req.grant.method} gives no address for an invoice`);
    const { chainId, viewing, spending, a } = await setup(req), token = getAddress(req.asset.slice(req.asset.lastIndexOf(":") + 1));
    const own = invoiceAddress(canonical(req.reference), viewing, spending), to = getAddress(own.stealthAddress);
    const amount = req.amount === undefined ? "" : `&uint256=${rawUnits(req.amount, await tokenDecimals(a, token))}`;
    return { to, uri: `ethereum:${token}@${chainId}/transfer?address=${to}${amount}`, carry: { in: "address",
        announcement: { scheme_id: "1", stealth_address: to, ephemeral_public_key: own.ephemeralPublicKey, metadata: `0x${own.viewTag.toString(16).padStart(2, "0")}` } } };
}

/** The contract whose events name the one-time addresses of a method: the ERC-5564 announcer, or Umbra itself. */
const announcedBy = (req: { settings: Record<string, unknown> }, method: string) =>
    method === "umbra-viewing-key" ? getAddress(setting(req, "umbra", UMBRA)) : getAddress(setting(req, "announcer", ANNOUNCER_ADDRESS));

// last, so that everything above exists before the request is answered
await serve(new URL("../adapter.json", import.meta.url), { read, receive, async sync(req) {
    if (req.method === "fluidkey-viewing-key") throw new AdapterError("request-invalid", "Fluidkey announces nothing: there is no history to keep");
    const [a] = await endpoints(req, Number(req.network.split(":")[1])), from = setting<number | null>(req, "history_from", null);
    return syncLogs(a, { ...allLogs(a, req.network, announcedBy(req, req.method), from), state: req.state });
} });
