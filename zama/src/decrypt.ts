/* HOW THE BOOKS READ AN ENCRYPTED AMOUNT.
 *
 * The readers never decrypt anything themselves: they are given a `Decrypt` function. Two are provided:
 *
 *   ownerDecrypt     the account's owner reads its own amounts, with its own key;
 *   delegateDecrypt  someone the owner has NAMED reads them, with the delegate's own key. The owner names the delegate
 *                    on chain, per contract and with an expiry (ACL.delegateForUserDecryption), and can remove it at
 *                    any time (ACL.revokeDelegationForUserDecryption). The delegate never holds the owner's key.
 *
 * Both work with Zama's relayer SDK (`createInstance(SepoliaConfig | MainnetConfig)`, plus an API key on mainnet) and
 * with the Hardhat plugin's mock (`fhevm` from "hardhat"), which offer the same methods. The decrypted amount comes
 * back from Zama's key service encrypted to a fresh key pair made here (ML-KEM in the relayer SDK). */

/** Decrypt one handle belonging to `contract`. Returns null when this reader is not allowed to read it.
 *  A reader remembers what it has read (one close asks for the same balance many times): make a new reader for each
 *  close, so that a delegation removed since is honoured. */
export type Decrypt = (handle: string, contract: string) => Promise<bigint | null>;

/** The methods used, as both Zama's relayer SDK instance and the Hardhat plugin's `fhevm` provide them. */
export interface FhevmLike {
  generateKeypair(): { publicKey: string; privateKey: string };
  createEIP712(publicKey: string, contracts: string[], start: number, days: number): Eip712;
  createDelegatedUserDecryptEIP712(publicKey: string, contracts: string[], delegator: string, start: number, days: number): Eip712;
  userDecrypt(pairs: { handle: string; contractAddress: string }[], privateKey: string, publicKey: string, signature: string,
    contracts: string[], user: string, start: number, days: number): Promise<Record<string, unknown>>;
  delegatedUserDecrypt(pairs: { handle: string; contractAddress: string }[], privateKey: string, publicKey: string, signature: string,
    contracts: string[], delegator: string, delegate: string, start: number, days: number): Promise<Record<string, unknown>>;
}
type Eip712 = { domain: any; types: any; primaryType: string; message: any };
/** Whoever signs the decryption request: an ethers Wallet or signer. */
export interface TypedSigner {
  address: string;
  signTypedData(domain: any, types: any, value: any): Promise<string>;
}

export type DecryptOptions = {
  /** How long the signed request stays valid, in days (1 by default). */
  days?: number;
  /** Attempts per handle before giving up (3 by default): the relayer is a network service. */
  attempts?: number;
  /** The relayer SDK wants the signature without its 0x; the Hardhat mock takes it either way. */
  bareSignature?: boolean;
};

const ZERO_HANDLE = "0x" + "00".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function reader(read: (handle: string, contract: string) => Promise<Record<string, unknown>>, attempts: number): Decrypt & { requests: () => number } {
  const cache = new Map<string, bigint | null>();
  let requests = 0;
  const decrypt = async (handle: string, contract: string) => {
    if (handle === ZERO_HANDLE) return 0n; // never set: an empty balance
    const k = `${contract.toLowerCase()}:${handle.toLowerCase()}`;
    if (cache.has(k)) return cache.get(k)!;
    let v: bigint | null = null;
    for (let i = 0; i < attempts && v === null; i++) {
      try {
        requests++;
        const r = await read(handle, contract);
        const x = r[handle] ?? r[handle.toLowerCase()];
        v = x === undefined ? null : BigInt(x as bigint);
      } catch {
        if (i < attempts - 1) await sleep(1500 * (i + 1));
      }
    }
    cache.set(k, v);
    return v;
  };
  return Object.assign(decrypt, { requests: () => requests });
}

/** The owner reads its own amounts. One signature covers every contract listed. */
export async function ownerDecrypt(fhevm: FhevmLike, owner: TypedSigner, contracts: string[], o: DecryptOptions = {}) {
  const days = o.days ?? 1;
  const kp = fhevm.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = fhevm.createEIP712(kp.publicKey, contracts, start, days);
  let sig = await owner.signTypedData(eip.domain, { [eip.primaryType]: eip.types[eip.primaryType] }, eip.message);
  if (o.bareSignature) sig = sig.replace(/^0x/, "");
  return reader((handle, contract) => fhevm.userDecrypt([{ handle, contractAddress: contract }], kp.privateKey, kp.publicKey, sig, contracts, owner.address, start, days), o.attempts ?? 3);
}

/** A named delegate reads the owner's amounts, with the delegate's own key. One signature covers every contract
 *  listed; each must carry a live delegation from the owner to this delegate, or its amounts read as null. */
export async function delegateDecrypt(fhevm: FhevmLike, delegate: TypedSigner, owner: string, contracts: string[], o: DecryptOptions = {}) {
  const days = o.days ?? 1;
  const kp = fhevm.generateKeypair();
  const start = Math.floor(Date.now() / 1000);
  const eip = fhevm.createDelegatedUserDecryptEIP712(kp.publicKey, contracts, owner, start, days);
  let sig = await delegate.signTypedData(eip.domain, { [eip.primaryType]: eip.types[eip.primaryType] }, eip.message);
  if (o.bareSignature) sig = sig.replace(/^0x/, "");
  return reader(
    (handle, contract) => fhevm.delegatedUserDecrypt([{ handle, contractAddress: contract }], kp.privateKey, kp.publicKey, sig, contracts, owner, delegate.address, start, days),
    o.attempts ?? 3,
  );
}
