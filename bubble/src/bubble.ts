/* Bubble as the reader speaks to it: its contracts on each chain, its proxy, the reader's AES key, and the values it opens for the
   reader on the account's behalf, each answer checked against the evaluators the chain names. */
import { Interface, getBytes, type Wallet } from "ethers";
import {
    buildEncryptToUserResultTypedData, buildEncryptToUserTypedData, buildOnboardUserTypedData, decrypt, eip712SignedMessage, generateRSAKeyPair,
    reconstructUserKey, signEIP712, verifySignatures,
} from "soda-bubble-sdk";
import { AdapterError, patiently, reason, withoutPaths } from "../../core/adapter.js";
import type { Evm } from "../../core/endpoint.js";
import type { Service } from "../../core/erc7984.js";

/** Bubble's contracts and proxy on each chain it runs on (docs.sodalabs.xyz, Contract addresses). */
export const CHAINS: Record<number, { acl: string; verifier: string; proxy: string }> = {
    1: { acl: "0x6d367E9D7e160a38dd593D1D41Eb3c9D4f8930a6", verifier: "0xfAF57a0BD933ac1a30f156a712bfE52e4436ea8E", proxy: "https://proxy.bubble.sodalabs.xyz" },
    42161: { acl: "0xb245bfe0e8D4675cC16dd081B8b2A56Dd55332f1", verifier: "0x6CaB774Fb862eC36F5793d1f20266ca7B52ad79A", proxy: "https://proxy.bubble.sodalabs.xyz" },
    137: { acl: "0x6d367E9D7e160a38dd593D1D41Eb3c9D4f8930a6", verifier: "0xfAF57a0BD933ac1a30f156a712bfE52e4436ea8E", proxy: "https://proxy.bubble.sodalabs.xyz" },
    42220: { acl: "0x6d367E9D7e160a38dd593D1D41Eb3c9D4f8930a6", verifier: "0xfAF57a0BD933ac1a30f156a712bfE52e4436ea8E", proxy: "https://proxy.bubble.sodalabs.xyz" },
    43114: { acl: "0x6d367E9D7e160a38dd593D1D41Eb3c9D4f8930a6", verifier: "0xfAF57a0BD933ac1a30f156a712bfE52e4436ea8E", proxy: "https://proxy.bubble.sodalabs.xyz" },
    11155111: { acl: "0x042bb9e9F4b6503D63E6b56b39114A634cd60a6b", verifier: "0x61C0D5211F85Db7367fb18bB3D0D94a0f6b8E578", proxy: "https://proxy.testnet.bubble.sodalabs.xyz" },
};
export const TOKEN = new Interface([
    "event PrivateTransfer(address indexed from, address indexed to, uint256 amount)",
    "event Transfer(address indexed _from, address indexed _to, uint256 _value)",
    "event Shield(address indexed from, uint256 amount)",
    "event UnshieldRequested(address indexed to, uint256 amount)",
    "event OPRFMinted(address indexed user, uint256 x, uint256 y, uint256 q)",
    "function balanceOf(address) view returns (uint256)",
    "function decimals() view returns (uint8)",
    "function master() view returns (address)",
]);
export const ACL = new Interface(["function isFullViewPermitted(address,address) view returns (bool)", "function isContractViewPermitted(address,address,address) view returns (bool)"]);
const VERIFIER = new Interface(["function getSigners() view returns (address[])", "function getN() view returns (uint256)", "function getT() view returns (uint256)"]);
export const ZERO = "0x0000000000000000000000000000000000000000";
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const handleBytes = (h: string) => Buffer.from(h.replace(/^0x/, "").padStart(64, "0"), "hex");
export const asHandle = (v: bigint | string) => "0x" + BigInt(v).toString(16).padStart(64, "0");

/** A question to Bubble's proxy, asked again while it is busy or a value is still being computed; an error names the proxy by its host. */
async function proxy<T>(url: string, route: string, body: unknown): Promise<T> {
    const r = await fetch(`${url.replace(/\/+$/, "")}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await r.text();
    if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}: ${(() => { try { return JSON.parse(text).error; } catch { return text.slice(0, 160); } })()}`), { retryAfter: r.status === 503 ? "2" : null });
    return JSON.parse(text) as T;
}

/** The evaluators whose signatures count, as Bubble's verifier on the chain names them. */
export async function evaluators(a: Evm, verifier: string) {
    const signers = await a.ask<string[]>(VERIFIER, verifier, "getSigners"), n = await a.ask<bigint>(VERIFIER, verifier, "getN"), t = await a.ask<bigint>(VERIFIER, verifier, "getT");
    if (!signers?.length || n === undefined || t === undefined) throw new AdapterError("endpoint-failed", `Bubble's verifier ${verifier} does not answer for its evaluators (${a.host})`);
    return { signers: [...signers], n: Number(n), t: Number(t) };
}

/** The reader's AES key, from Bubble: two shares encrypted to an RSA key made for this run, each signed by the evaluators. */
export async function aesKey(url: string, reader: Wallet, ev: Awaited<ReturnType<typeof evaluators>>): Promise<Uint8Array> {
    const { publicKey, privateKey } = generateRSAKeyPair(), der = Buffer.from(new Uint8Array(publicKey));
    const signature = await signEIP712(buildOnboardUserTypedData(der, Buffer.from(getBytes(reader.address)), 0) as never, Buffer.from(getBytes(reader.privateKey)));
    const r = await patiently(() => proxy<{ rsa_ciphertexts: string; mpc_signatures?: string[] }>(url, "/onboard", { rsa_public_key: b64(der), user_signature: b64(signature), address: reader.address }))
        .catch(e => { throw new AdapterError("endpoint-failed", `Bubble did not give the reader its key: ${withoutPaths(reason(e))}`); });
    const shares = Buffer.from(r.rsa_ciphertexts, "base64");
    if (shares.length !== 512 || !verifySignatures(shares, (r.mpc_signatures ?? []).map(s => Buffer.from(s, "base64")), ev.signers, ev.n, ev.t))
        throw new AdapterError("endpoint-failed", "the reader's key shares from Bubble are not signed by its evaluators: no key is made of them");
    return new Uint8Array(reconstructUserKey(Buffer.from(privateKey), shares.subarray(0, 256).toString("hex"), shares.subarray(256).toString("hex")));
}

/** Bubble as a service that opens the account's values for the reader: each encrypted to the reader on the account's behalf, the
    evaluators' signatures over the answer checked, and opened locally with the reader's AES key. */
export function bubble(url: string, chainId: number, reader: Wallet, owner: string, key: Uint8Array, ev: Awaited<ReturnType<typeof evaluators>>): Service {
    return {
        name: "Bubble", most: 32, refuses: /\b403\b|not permitted/i,
        async open(handles: string[]) {
            const bytes = handles.map(handleBytes);
            const signature = await signEIP712(buildEncryptToUserTypedData(bytes, Buffer.from(getBytes(owner)), chainId) as never, Buffer.from(getBytes(reader.privateKey)));
            const r = await proxy<{ output?: string; outputs?: string[]; mpc_signatures?: string[] }>(url, "/encrypt-to-user",
                { handles: bytes.map(b64), chain_id: chainId, sender: reader.address, owner, user_signature: b64(signature) });
            const outputs = (r.outputs ?? (r.output ? [r.output] : [])).map(o => Buffer.from(o, "base64"));
            if (outputs.length !== handles.length) throw new Error(`Bubble gave ${outputs.length} values for ${handles.length}`);
            const signed = eip712SignedMessage(buildEncryptToUserResultTypedData(bytes, Buffer.from(getBytes(reader.address)), outputs, chainId) as never);
            if (!verifySignatures(signed, (r.mpc_signatures ?? []).map(s => Buffer.from(s, "base64")), ev.signers, ev.n, ev.t)) throw new Error("its answer is not signed by its evaluators");
            return outputs.map(o => {
                const plain = o.length === 64 ? decrypt(key, o.subarray(16, 32), o.subarray(0, 16), o.subarray(48, 64), o.subarray(32, 48))
                    : o.length === 32 ? decrypt(key, o.subarray(16, 32), o.subarray(0, 16)) : (() => { throw new Error(`a value of ${o.length} bytes`); })();
                return [...plain].reduce((n, b) => (n << 8n) | BigInt(b), 0n);
            });
        },
    };
}
