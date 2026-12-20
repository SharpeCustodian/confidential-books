/* THE fhEVM MOCK, FOR TESTS: a Hardhat node that keeps every amount in the clear, checks who may open it, and answers in place
   of Zama's relayer. Where a read is to be proven it answers as Zama's servers do, sealed and signed (kms.ts), as the one
   server its KMSVerifier names: one server of one, so that its piece is the whole amount. */
import { createCipheriv, randomBytes } from "node:crypto";
import { JsonRpcProvider, SigningKey, getBytes } from "ethers";
import { ml_kem512 } from "@noble/post-quantum/ml-kem.js";
import { AdapterError } from "../../core/adapter";
import type { FhevmLike } from "./decrypt";
import { digestOf, messageOf, numbersOf, type Answer, type Asked, type Four, type Servers } from "./kms";

/** The key every fhEVM mock's server signs with: a constant of @fhevm/hardhat-plugin, worth nothing anywhere. */
const SERVER = new SigningKey("0x388b7680e4e1afa06efbfd45cdd1fe39f3c6af381df6555a19661f283b97de91");
const string = (b: Uint8Array) => { const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(b.length)); return Buffer.concat([n, b]); };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** A server's answer to a request for one amount: its piece, signed, and sealed to the request's one-time key. */
export function answerOf(server: number, key: SigningKey, piece: Four, asked: Asked, servers: Servers): Answer {
    const message = messageOf(piece, asked, servers), { r, s } = key.sign(digestOf(message, asked)), nonce = randomBytes(12);
    const { cipherText, sharedSecret } = ml_kem512.encapsulate(getBytes(asked.publicKey).slice(-800)), seal = createCipheriv("aes-256-gcm", sharedSecret, nonce);
    const body = Buffer.concat([seal.update(Buffer.concat([message, getBytes(r), getBytes(s), Buffer.alloc(32)])), seal.final(), seal.getAuthTag()]);
    const sealed = Buffer.concat([u32(5), string(Buffer.concat([nonce, string(cipherText), string(body)])), string(getBytes(asked.handle)), u32(2)]);
    return { payload: hex(Buffer.concat([string(Buffer.alloc(0)), string(Buffer.alloc(0)), u32(1), u32(0), sealed, u32(server), u32(0)])), signature: "" };
}
/** A one-time key pair that answers can be sealed to. */
export function oneTimeKeys() { const k = ml_kem512.keygen(); return { publicKey: `0x${hex(k.publicKey)}`, privateKey: `0x${hex(string(k.secretKey))}` }; }

export async function mockNetwork(url: string, chainId: number): Promise<{ fhevm: FhevmLike; acl: string; verifier: string }> {
    const { MockFhevmInstance, contracts } = await import("@fhevm/mock-utils");
    const provider = new JsonRpcProvider(url, chainId, { staticNetwork: true });
    const meta = await provider.send("fhevm_relayer_metadata", []).catch(() => {
        throw new AdapterError("request-invalid", "the endpoint is not a Hardhat node running the fhEVM mock");
    }) as { chainId: number; gatewayChainId: number; ACLAddress: `0x${string}`; KMSVerifierAddress: `0x${string}`; InputVerifierAddress: `0x${string}` };
    const kms = await contracts.KMSVerifier.create(provider, meta.KMSVerifierAddress);
    const input = await contracts.InputVerifier.create(provider, meta.InputVerifierAddress);
    const mock = await MockFhevmInstance.create(provider, provider, {
        verifyingContractAddressDecryption: kms.gatewayDecryptionAddress, verifyingContractAddressInputVerification: input.gatewayInputVerificationAddress,
        kmsContractAddress: meta.KMSVerifierAddress, inputVerifierContractAddress: meta.InputVerifierAddress, aclContractAddress: meta.ACLAddress,
        chainId: meta.chainId, gatewayChainId: meta.gatewayChainId,
    }, { inputVerifierProperties: input.inputVerifierProperties, kmsVerifierProperties: kms.kmsVerifierProperties }) as unknown as FhevmLike;
    const servers: Servers = { signers: [], domain: { name: "Decryption", version: "1", chainId: meta.gatewayChainId, verifyingContract: kms.gatewayDecryptionAddress } };
    const ask = mock.delegatedUserDecrypt.bind(mock);
    return { acl: meta.ACLAddress, verifier: meta.KMSVerifierAddress, fhevm: Object.assign(mock, {
        generateKeypair: oneTimeKeys,                             // the mock's own are not ones anything can be sealed to
        delegatedUserDecrypt: async (...[pairs, privateKey, publicKey, signature, contracts, delegator, delegate, start, days, options]: Parameters<FhevmLike["delegatedUserDecrypt"]>) => {
            const opened = await ask(pairs, privateKey, publicKey, signature, contracts, delegator, delegate, start, days), [{ handle }] = pairs;
            options?.onProgress({ type: "succeeded", result: [answerOf(1, SERVER, numbersOf(BigInt(opened[handle] as bigint)), { user: delegate, publicKey, handle }, servers)] });
            return opened;
        },
    }) };
}
