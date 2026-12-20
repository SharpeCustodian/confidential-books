/* The test month's moves, made through MagicBlock's hosted payments API (it builds; the account's own key signs). */
import { Keypair } from "@solana/web3.js";
import { call, login, signAndSend, CLUSTER } from "./api.js";

export async function pay(from: Keypair, to: Keypair, mint: string, amount: bigint): Promise<string> {
    const t = await login(from);
    const built = await call("/v1/spl/transfer", { from: from.publicKey.toBase58(), to: to.publicKey.toBase58(), cluster: CLUSTER, mint, amount: Number(amount),
        visibility: "private", fromBalance: "ephemeral", toBalance: "ephemeral", initIfMissing: true, initAtasIfMissing: true }, t);
    return (await signAndSend(built, from, t)).signature;
}

export async function withdraw(owner: Keypair, mint: string, amount: bigint): Promise<string> {
    const t = await login(owner);
    const built = await call("/v1/spl/withdraw", { owner: owner.publicKey.toBase58(), cluster: CLUSTER, mint, amount: Number(amount), initAtasIfMissing: true }, t);
    return (await signAndSend(built, owner, t)).signature;
}
