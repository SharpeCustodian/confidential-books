/* The shared test's cases for this adapter (spec/adapter.md), from the two scenarios of one network: the sharing one
   (test/scenario/month-scenario.ts locally, public.ts on a public network) and the observer one (observer-scenario.ts,
   public-observer.ts). Writes the grants' material and conformance-case.json into OUT (scratch: it holds test permits).
     SHARING=<scenario json> OBSERVER=<observer scenario json> OUT=<scratch folder> npx tsx test/conformance.ts
     npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JsonRpcProvider } from "ethers";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createCofheClient, createCofheConfig } from "@cofhe/sdk/node";
import { ACPUtils } from "@cofhe/sdk/acps";
import { hardhat, baseSepolia, arbSepolia } from "@cofhe/sdk/chains";

const sh = JSON.parse(readFileSync(process.env.SHARING!, "utf8")), ob = JSON.parse(readFileSync(process.env.OBSERVER!, "utf8")), OUT = process.env.OUT!;
mkdirSync(OUT, { recursive: true, mode: 0o700 });
const cid = sh.chainId ?? 31337, N = `eip155:${cid}`;
const chain = ({ "base-sepolia": baseSepolia, "arb-sepolia": arbSepolia } as Record<string, typeof hardhat>)[sh.network] ?? hardhat;
const endpoints = sh.network ? [sh.rpc, ({ "base-sepolia": "https://base-sepolia-rpc.publicnode.com", "arb-sepolia": "https://arbitrum-sepolia-rpc.publicnode.com" } as Record<string, string>)[sh.network]] : [sh.rpc];

// a permit made by its own key (the local scenario hands over keys: Hardhat's helper signs only for the node's accounts)
const selfAcp = async (pk: string, name: string) => {
    const account = privateKeyToAccount(pk as `0x${string}`), viemChain = { id: cid, name: `chain ${cid}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [ob.rpc] } } } as const;
    const client = createCofheClient(createCofheConfig({ supportedChains: [chain] }));
    await client.connect(createPublicClient({ chain: viemChain, transport: http(ob.rpc) }) as never, createWalletClient({ chain: viemChain, transport: http(ob.rpc), account }) as never);
    return ACPUtils.serialize(await client.acp.createSelf({ issuer: account.address, name }));
};
const file = (name: string, value: unknown) => { const f = join(OUT, name); writeFileSync(f, JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v), { mode: 0o600 }); return f; };
const shared = file("share.acp.json", sh.acp), revoked = file("revoked.acp.json", sh.revokedAcp), bobs = file("bob-share.acp.json", sh.bobAcp);
const first = file("observer.acp.json", ob.acp ?? await selfAcp(ob.observerKey, "books observer"));
const second = file("second-observer.acp.json", ob.secondAcp ?? await selfAcp(ob.secondKey, "the second observer"));
const stranger = file("stranger.acp.json", ob.strangerAcp ?? await selfAcp(ob.strangerKey, "not the observer"));
const fingerprint = (f: string) => "sha256:" + createHash("sha256").update(readFileSync(f)).digest("hex");

// the periods start a minute before the scenarios' first block: the same reads as from midnight, without a day of blocks
const chainTime = async (block: number) => new Date(Number((await new JsonRpcProvider(ob.rpc).getBlock(block))!.timestamp) * 1000);
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const start = iso(new Date((await chainTime(Math.min(sh.fromBlock, ob.fromBlock))).getTime() - 60_000)), end = iso(new Date(Date.now() + 3_600_000));
const changed = iso(await chainTime(ob.replaced));
let n = 0;
const sharing = (material: string) => ({ version: "read-grant/0", id: `urn:uuid:fhenix-share-${++n}`, family: "decrypt", method: "fhenix-sharing-acp",
    account: `${N}:${sh.alice}`, assets: [`${N}/erc7984:${sh.token}`], reader: `${N}:${sh.reader}`,
    material: { kind: "imported sharing ACP", fingerprint: fingerprint(material), held_by: "the test" }, from: start, revocable: "network", issued_by: `${N}:${sh.alice}`, issued_at: start });
const observer = (material: string, reader: string, account?: string) => ({ version: "read-grant/0", id: `urn:uuid:fhenix-observer-${++n}`, family: "decrypt",
    method: "fhenix-token-observer", ...(account ? { account: `${N}:${account}` } : {}), assets: [`${N}/erc7984:${ob.token}`], reader: `${N}:${reader}`,
    material: { kind: "the observer's own permit", fingerprint: fingerprint(material), held_by: "the test" }, from: start, revocable: "forward", issued_by: `${N}:${ob.token}`, issued_at: start });
const req = (grant: object, material: string, from: string, until: string) => ({ version: "read-request/0", action: "read", grant, material, period: { from, until }, endpoints, settings: {} });

const alice = [["public to private", "1000.000000"], ["paid", "-250.000000"], ["received", "50.000000"], ["private to public", "-100.000000"]];
const cases = [
    { name: "Alice's month through the share she gave the reader", request: req(sharing(shared), shared, start, end), expect: { movements: alice, closing: "700.000000" } },
    { name: "a share Bob gave the reader, offered under Alice's grant", request: req(sharing(bobs), bobs, start, end), expect: { error: "material-refused" } },
    { name: "the share Alice revoked", request: req(sharing(revoked), revoked, start, end), expect: { error: "access-refused" } },
    { name: "Alice's books by the first observer, until the token named another", request: req(observer(first, ob.observer, ob.alice), first, start, changed),
      expect: { movements: alice, closing: "700.000000" } },
    { name: "every account the first observer reads, until the token named another", request: req(observer(first, ob.observer), first, start, changed),
      expect: { movements: [["public to private", "1000.000000"], ["paid", "-250.000000"], ["received", "250.000000"], ["paid", "-50.000000"], ["received", "50.000000"], ["private to public", "-100.000000"]] } },
    { name: "after the token named another, the first observer reads none of what came", request: req(observer(first, ob.observer, ob.alice), first, changed, end),
      expect: { movements: [], problems: 1 } },
    { name: "the second observer, on Alice's history from before it was named", request: req(observer(second, ob.second, ob.alice), second, start, end), expect: { error: "access-refused" } },
    { name: "a stranger's own permit, under the first observer's grant", request: req(observer(stranger, ob.observer, ob.alice), stranger, start, end), expect: { error: "material-refused" } },
];
const out = join(OUT, "conformance-case.json");
writeFileSync(out, JSON.stringify({ version: "conformance-case/0", adapter: "fhenix", cases }, null, 2) + "\n");
console.log(`${cases.length} cases written: ${out}`);
process.exit(0);
