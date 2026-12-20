//! The keys the books read with, and nothing that can sign.
//!
//! A keys file is JSON: `{"elgamal": [64 bytes], "aes": [16 bytes]}` holds an account owner's two decryption keys
//! (`export-keys` derives them from the wallet exactly as the wallet does: `derive_confidential_keys`, empty seed, as
//! spl-token-cli 5.7); `{"elgamal": [64 bytes]}` holds a mint auditor's key (`auditor-key` makes one). The ElGamal key
//! reads every amount sent to its holder; the AES key reads the owner's available balance. Neither can sign or spend.
//! A wallet keypair, which can, is a bare list of 64 bytes and is refused as material.

use crate::chain::{refusal, Res, LO_BITS};
use serde_json::{json, Value};
use solana_keypair::read_keypair_file;
use solana_signer::EncodableKey;
use solana_zk_sdk::encryption::auth_encryption::{AeCiphertext, AeKey};
use solana_zk_sdk::encryption::derivation::derive_confidential_keys;
use solana_zk_sdk::encryption::elgamal::{ElGamalCiphertext, ElGamalKeypair};

pub struct OwnerKeys { pub elgamal: ElGamalKeypair, pub aes: AeKey }

pub enum Material { Owner(OwnerKeys), Auditor(ElGamalKeypair) }

/// The keys in a keys file. Every failure is a refusal of the material, worded for whoever holds it.
pub fn read(path: &str) -> Res<Material> {
    let refused = |why: &str| refusal("material-refused", why.to_string());
    let text = std::fs::read_to_string(path).map_err(|_| refused("the material cannot be read"))?;
    let v: Value = serde_json::from_str(&text).map_err(|_| refused("the material is not a keys file"))?;
    if v.is_array() { return Err(refused("the material is a wallet keypair, which can sign: give the decryption keys (`cbooks-solana export-keys`)")); }
    let bytes = |k: &str| -> Option<Vec<u8>> { v.get(k)?.as_array()?.iter().map(|b| b.as_u64().and_then(|b| u8::try_from(b).ok())).collect() };
    let elgamal = bytes("elgamal").and_then(|b| ElGamalKeypair::try_from(b.as_slice()).ok())
        .ok_or_else(|| refused("the keys file holds no ElGamal key pair"))?;
    match v.get("aes") {
        None => Ok(Material::Auditor(elgamal)),
        Some(_) => {
            let aes = bytes("aes").filter(|b| b.len() == 16).and_then(|b| AeKey::read(&mut json!(b).to_string().as_bytes()).ok())
                .ok_or_else(|| refused("the keys file's AES key is not 16 bytes"))?;
            Ok(Material::Owner(OwnerKeys { elgamal, aes }))
        }
    }
}

fn from_wallet(path: &str) -> Result<OwnerKeys, String> {
    let signer = read_keypair_file(path).map_err(|e| format!("{path}: {e}"))?;
    let (elgamal, aes) = derive_confidential_keys(&signer, b"").map_err(|e| format!("deriving the keys: {e}"))?;
    Ok(OwnerKeys { elgamal, aes })
}

/// Derive the owner's decryption keys from the wallet once and write them to a keys file, readable by this user only.
pub fn export(wallet: &str, out: &str) -> Result<(), String> {
    let k = from_wallet(wallet)?;
    let mut aes = Vec::new();
    k.aes.write(&mut aes).map_err(|e| e.to_string())?;
    let aes: Value = serde_json::from_slice(&aes).map_err(|e| e.to_string())?;
    write(out, &json!({ "elgamal": <[u8; 64]>::from(&k.elgamal).to_vec(), "aes": aes }), true)
}

/// A new auditor key pair, written to a keys file (never over an existing one); returns the public key in the base64
/// form `spl-token update-confidential-transfer-settings --auditor-pubkey` takes.
pub fn new_auditor(out: &str) -> Result<String, String> {
    use base64::Engine;
    let k = ElGamalKeypair::new_rand();
    write(out, &json!({ "elgamal": <[u8; 64]>::from(&k).to_vec() }), false)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(k.pubkey().to_bytes()))
}

fn write(path: &str, keys: &Value, replace: bool) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).create_new(!replace).truncate(true).mode(0o600).open(path)
        .map_err(|e| format!("{path}: {e}"))?;
    f.write_all(keys.to_string().as_bytes()).map_err(|e| format!("{path}: {e}"))
}

pub fn pubkey(k: &ElGamalKeypair) -> [u8; 32] { k.pubkey().to_bytes() }

/// An AES-encrypted balance, decrypted (None: not this key's).
pub fn aes_decrypt(k: &AeKey, b: &[u8]) -> Option<u64> { AeCiphertext::from_bytes(b).and_then(|c| k.decrypt(&c)) }

/// An amount carried in two parts, low and high (None: not this key's). Of a balance the low part can be below zero: a mint's fee was
/// taken from it part by part, and only the two together are an amount.
pub fn parts(k: &ElGamalKeypair, lo: &ElGamalCiphertext, hi: &ElGamalCiphertext) -> Option<u64> {
    let part = |c: &ElGamalCiphertext| k.secret().decrypt_u32(c).map(|v| v as i64);
    let below = || part(&(&ElGamalCiphertext::from_bytes(&[0; 64])? - lo)).map(|v| -v);
    u64::try_from(part(lo).or_else(below)? + (part(hi)? << LO_BITS)).ok()
}
pub fn eg_decrypt_parts(k: &ElGamalKeypair, lo: &[u8], hi: &[u8]) -> Option<u64> { parts(k, &ElGamalCiphertext::from_bytes(lo)?, &ElGamalCiphertext::from_bytes(hi)?) }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_balance_whose_low_part_is_below_zero_is_still_an_amount() {
        let k = ElGamalKeypair::new_rand();
        let part = |v: u64, less: u64| k.pubkey().encrypt(v).subtract_amount(less).to_bytes();
        // 1,875.25 less its fee of 18.7525, as Token-2022 keeps it: 2,896 - 9,204 in the low 16 bits
        assert_eq!(eg_decrypt_parts(&k, &part(2896, 9204), &part(28614, 286)), Some(1_875_250_000 - 18_752_500));
        assert_eq!(eg_decrypt_parts(&k, &part(57376, 11520), &part(47309, 305)), Some(3_100_500_000 - 20_000_000));
        assert_eq!(eg_decrypt_parts(&k, &part(0, 1), &part(0, 0)), None, "but nothing below zero is one");
    }
}
