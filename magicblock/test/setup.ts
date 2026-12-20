/* A fresh test account for test/live.ts on Solana devnet: test keys (made here if missing; readable by this user only,
   never printed), a test token, 1,000 of it minted to alice and moved into MagicBlock's private network (which also
   creates its vault for the token and alice's permission record). Needs about 0.02 devnet SOL on alice for the first run:
   the script prints alice's address and stops if she has less. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { call, login, signAndSend, CLUSTER } from "./api.js";

mkdirSync(".keys", { recursive: true, mode: 0o700 });
if (!existsSync(".keys/magicblock-keys.json"))
    writeFileSync(".keys/magicblock-keys.json", JSON.stringify(Object.fromEntries(["alice", "bob", "reader"].map(n => [n, Array.from(Keypair.generate().secretKey)]))), { mode: 0o600 });
const keys = JSON.parse(readFileSync(".keys/magicblock-keys.json", "utf8"));
const alice = Keypair.fromSecretKey(Uint8Array.from(keys.alice));
const c = new Connection("https://api.devnet.solana.com", "confirmed");
const sol = (await c.getBalance(alice.publicKey)) / LAMPORTS_PER_SOL;
console.log(`alice ${alice.publicKey.toBase58()}: ${sol} devnet SOL`);
if (sol < 0.02) { console.log("fund alice with about 0.02 devnet SOL (faucet.solana.com), then run this again"); process.exit(1); }
const mint = await createMint(c, alice, alice.publicKey, null, 6);
const ata = await getOrCreateAssociatedTokenAccount(c, alice, mint, alice.publicKey);
await mintTo(c, alice, mint, ata.address, alice, 1_000_000_000n);
const t = await login(alice);
const built = await call("/v1/spl/deposit", { owner: alice.publicKey.toBase58(), cluster: CLUSTER, mint: mint.toBase58(), amount: 1_000_000_000, private: true,
    initVaultIfMissing: true, initAtasIfMissing: true }, t);
console.log("deposit:", (await signAndSend(built, alice, t)).signature);
writeFileSync(".keys/state.json", JSON.stringify({ mint: mint.toBase58() }), { mode: 0o600 });
console.log(`test token ${mint.toBase58()}: 1,000 moved into the private network (give it a minute before test/e2e.ts)`);
