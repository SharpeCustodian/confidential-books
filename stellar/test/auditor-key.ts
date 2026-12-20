/* A fresh auditor key pair for the testnet deployment (the walkthrough's example key has a public secret): writes
   <name>.sk and <name>.pub (the point aud_sk·H, as the auditor registry takes it) into the scratch config dir.
     npx tsx test/auditor-key.ts <dir> [name, default auditor] */
import { writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mul, H, affine, R } from "../src/crypto.js";
const dir = process.argv[2], name = process.argv[3] ?? "auditor";
let sk = 0n; while (sk === 0n || sk >= R) { const b = randomBytes(32); b[0] &= 0x3f; sk = BigInt("0x" + b.toString("hex")); }
const P = affine(mul(H, sk));
writeFileSync(`${dir}/${name}.sk`, "0x" + sk.toString(16).padStart(64, "0"), { mode: 0o600 });
writeFileSync(`${dir}/${name}.pub`, P.x.toString(16).padStart(64, "0") + P.y.toString(16).padStart(64, "0"));
console.log("auditor key written (public key on H)");
