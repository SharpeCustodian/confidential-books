//! WHAT ANYONE CAN FETCH of one token account: its state at a finalized slot, and every step that led there, oldest first, with
//! the confidential amounts still encrypted. The owner's read (owner.rs) opens them with the keys; the read by proof (proof.rs)
//! has none, and does the same steps again on the encrypted amounts themselves.

use crate::chain::*;
use solana_zk_sdk::encryption::{elgamal::ElGamalCiphertext as Ct, grouped_elgamal::GroupedElGamalCiphertext};

pub struct Step { pub time: i64, pub slot: u64, pub sig: String, pub what: What,
    /// what the payer wrote on it: a memo, which anyone can read
    pub reference: Option<String>,
    /// how far the account's public balance moved over the transaction
    pub public: Option<i128> }

/// Balances the owner alone can decrypt (`left`, `now`) come as the AES ciphertext the instruction carries.
pub enum What {
    Minted(u64),
    PublicOut { to: String, amount: u64 }, PublicIn { from: String, amount: u64 },
    Deposit(u64), Withdraw { amount: u64, left: Vec<u8> }, Applied { now: Vec<u8> }, Emptied,
    Out { to: String, own: bool, left: Vec<u8>, sent: Result<Sent, String> },
    In { from: String, own: bool, sent: Result<Sent, String> },
}

/// A transfer's amount as it is encrypted to one of its two accounts, whose ElGamal key is `key`: the low 16 bits and the high 32.
pub struct Sent { pub key: [u8; 32], pub lo: Ct, pub hi: Ct,
    /// what a mint that takes a fee takes of what arrives, encrypted to the recipient
    pub fee: Option<(Ct, Ct)> }
impl Sent {
    /// What it moves in this account's balance, as one ciphertext: the amount, less the fee where this is the recipient.
    pub fn moved(&self) -> Ct {
        let amount = joined(&self.lo, &self.hi);
        match &self.fee { Some((lo, hi)) => &amount - &joined(lo, hi), None => amount }
    }
}
/// An amount's two parts as one ciphertext.
pub fn joined(lo: &Ct, hi: &Ct) -> Ct { lo + &(hi * &(1u64 << LO_BITS)) }

/// The account at one finalized slot, as the network holds it.
pub struct Public { pub slot: u64, pub raw: Vec<u8>, pub mint: String, pub owner: String, pub steps: Vec<Step> }
impl Public { pub fn confidential(&self) -> Option<&[u8]> { extension(&self.raw, EXT_CT_ACCOUNT) } }

/// The account now, at a finalized slot. Its history is read up to the same one.
pub fn account(url: &str, account: &str) -> Res<Public> {
    let (slot, found) = crate::chain::account(url, account)?;
    let raw = match found {
        Some((program, raw)) if program == TOKEN_2022 && raw.len() > 165 && raw[165] == 2 => raw,
        _ => return Err(refusal("request-invalid", format!("{account} is not a Token-2022 token account"))),
    };
    Ok(Public { slot, mint: bs58::encode(&raw[..32]).into_string(), owner: bs58::encode(&raw[32..64]).into_string(), raw, steps: vec![] })
}

impl Public {
    /// Every step in the account's balances, with all that the encrypted balance is made of.
    pub fn fetch(&mut self, url: &str, account: &str) -> Res<()> {
        let mut owners = Owners::new(url);
        let is = |a: Option<&String>| a.map(String::as_str) == Some(account);
        for (sig, _) in signatures(url, account, None, self.slot)? {
            let tx = Tx::fetch(url, &sig)?;
            // the program looks at its own accounts by their places, and lets anyone add others after them: an instruction that only
            // names this account is none of its steps
            for (i, ix) in tx.ixs.iter().enumerate().filter(|(_, ix)| ix.program == TOKEN_2022 && !ix.data.is_empty() && ix.accounts.iter().any(|a| a == account)) {
                let (data, accts) = (&ix.data, &ix.accounts);
                let mut push = |what: What, note: bool| self.steps.push(Step { time: tx.time, slot: tx.slot, sig: sig.clone(), what, reference: if note { tx.memo(i) } else { None }, public: tx.token_step(account) });
                match (data[0], data.get(1).copied()) {
                    (MINT_TO | MINT_TO_CHECKED, _) if is(accts.get(1)) && data.len() >= 9 => push(What::Minted(u64le(&data[1..])), false),
                    (TRANSFER | TRANSFER_CHECKED, _) if data.len() >= 9 => {
                        let (src, dst) = if data[0] == TRANSFER { (0, 1) } else { (0, 2) };
                        let amount = u64le(&data[1..]);
                        if is(accts.get(src)) { push(What::PublicOut { to: accts[dst].clone(), amount }, true); }
                        if is(accts.get(dst)) { push(What::PublicIn { from: accts[src].clone(), amount }, true); }
                    }
                    (CT, Some(CT_DEPOSIT)) if is(accts.first()) && data.len() >= 10 => push(What::Deposit(u64le(&data[2..])), false),
                    (CT, Some(CT_WITHDRAW)) if is(accts.first()) && data.len() >= 11 + AE => push(What::Withdraw { amount: u64le(&data[2..]), left: data[11..11 + AE].into() }, false),
                    (CT, Some(CT_APPLY)) if is(accts.first()) && data.len() >= 10 + AE => push(What::Applied { now: data[10..10 + AE].into() }, false),
                    (CT, Some(CT_EMPTY)) if is(accts.first()) => push(What::Emptied, false),
                    (CT, Some(CT_TRANSFER | CT_TRANSFER_WITH_FEE)) if data.len() >= 2 + AE + 128 + 3 && accts.len() >= 3 => {
                        let (from, to) = (&accts[0], &accts[2]);
                        let mut mine = |other: &String| -> Res<bool> { Ok(from != to && owners.of(other)?.as_deref() == Some(self.owner.as_str())) };
                        if from == account {
                            let (sent, own) = (sent(url, &tx, &sig, ix, 0, false)?, mine(to)?);
                            push(What::Out { to: to.clone(), own, left: data[2..2 + AE].into(), sent }, true);
                        }
                        if to == account {
                            let (sent, own) = (sent(url, &tx, &sig, ix, 1, from != to)?, mine(from)?);
                            push(What::In { from: from.clone(), own, sent }, true);
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

/// A transfer's amount for one side (0 = sender, 1 = recipient), from its ciphertext-validity proof. An endpoint failure stops the
/// read; a proof that cannot be found is this amount's failure.
fn sent(url: &str, tx: &Tx, sig: &str, ix: &Ix, side: usize, with_fee: bool) -> Res<Result<Sent, String>> {
    // the proof's three keys (sender, recipient, auditor), then the amount in two grouped ciphertexts, one handle each
    let c = match proof_of(url, tx, sig, ix, 1, VERIFY_3_HANDLES_BATCHED, 352)? { Ok(c) => c, Err(why) => return Ok(Err(why)) };
    let part = |r: std::ops::Range<usize>| GroupedElGamalCiphertext::<3>::from_bytes(&c[r]).and_then(|g| g.to_elgamal_ciphertext(side).ok());
    let (Some(lo), Some(hi)) = (part(96..224), part(224..352)) else { return Ok(Err("the proof's amount is not a ciphertext".into())) };
    let mut fee = None;
    if with_fee && ix.data[1] == CT_TRANSFER_WITH_FEE {
        // two keys (recipient, fee authority), then the fee in two grouped ciphertexts
        let f = match proof_of(url, tx, sig, ix, 3, VERIFY_2_HANDLES_BATCHED, 256)? { Ok(f) => f, Err(why) => return Ok(Err(why)) };
        let part = |r: std::ops::Range<usize>| GroupedElGamalCiphertext::<2>::from_bytes(&f[r]).and_then(|g| g.to_elgamal_ciphertext(0).ok());
        fee = Some(match (part(64..160), part(160..256)) { (Some(lo), Some(hi)) => (lo, hi), _ => return Ok(Err("the proof's fee is not a ciphertext".into())) });
    }
    Ok(Ok(Sent { key: c[32 * side..32 * side + 32].try_into().unwrap(), lo, hi, fee }))
}

/// One of a transfer's proofs, the `nth` of those its offsets list, as the proof program was given it. It sits either in the same
/// transaction (a non-zero offset from the top-level instruction) or in a context account a transaction before created, among
/// the transfer's accounts.
fn proof_of(url: &str, tx: &Tx, sig: &str, ix: &Ix, nth: usize, kind: u8, size: usize) -> Res<Result<Vec<u8>, String>> {
    // equality, ciphertext validity, range; with a fee: equality, ciphertext validity, the fee's share, the fee's validity, range
    let n = if ix.data[1] == CT_TRANSFER { 3 } else { 5 };
    let Some(offsets) = ix.data.get(2 + AE + 128..2 + AE + 128 + n) else { return Ok(Err("the transfer's data is short".into())) };
    let proof: Vec<u8> = if offsets[nth] != 0 {
        match tx.top_level((ix.top as i64 + offsets[nth] as i8 as i64) as usize) {
            Some(p) if p.program == ZK_PROOF => p.data.clone(),
            _ => return Ok(Err("the proof instruction is missing".into())),
        }
    } else {
        // the context accounts follow source, mint and destination: the instructions sysvar first if any proof is in the
        // transaction, then the account of each proof that is not
        let at = 3 + offsets.iter().any(|o| *o != 0) as usize + offsets[..nth].iter().filter(|o| **o == 0).count();
        let Some(ctx) = ix.accounts.get(at) else { return Ok(Err("no proof account".into())) };
        // the last proof put there before the transfer: whoever made the account can close it afterwards, and use its address for another
        let before: Vec<_> = signatures(url, ctx, None, tx.slot)?.into_iter().take_while(|(s, _)| s != sig).collect();
        let mut found = None;
        for (s, _) in before.iter().rev() {
            found = Tx::fetch(url, s)?.ixs.into_iter().rfind(|p| p.program == ZK_PROOF && p.data.first() == Some(&kind) && p.accounts.first() == Some(ctx)).map(|p| p.data);
            if found.is_some() { break; }
        }
        match found { Some(p) => p, None => return Ok(Err("the proof was not found".into())) }
    };
    if proof.first() != Some(&kind) || proof.len() < 1 + size { return Ok(Err("not a transfer proof".into())); }
    Ok(Ok(proof[1..].to_vec()))
}
