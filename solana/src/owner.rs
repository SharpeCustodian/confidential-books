//! THE OWNER'S READ: one token account, every instruction that touched it, oldest first, replayed with the owner's two
//! decryption keys. Every confidential amount is read two ways where the chain allows it:
//!   - a payment OUT: the step between two available balances only the owner can decrypt (the transfer carries the
//!     sender's new balance under its AES key), and the amount itself, decrypted with the ElGamal key from the
//!     transfer's ciphertext-validity proof (the sender's handle);
//!   - a payment IN: the amount from the same proof (the recipient's handle); then, when the owner applies the pending
//!     balance, the rise in the available balance must equal what was waiting (or, if nothing applied it yet, the
//!     pending balance on the chain must);
//!   - a deposit or withdrawal: the amount in the instruction (public), and the account's public balance step over the
//!     same transaction; a withdrawal also by the available balance's step.
//! The account's state (both balances, decrypted) is taken at the same finalized slot as its history, so the replay
//! and the chain can be compared exactly.

use crate::chain::*;
use crate::keys::{aes_decrypt, eg_decrypt_parts, parts, pubkey, OwnerKeys};
use crate::steps::{self, Public, Sent, Step, What};
use solana_zk_sdk::encryption::elgamal::ElGamalCiphertext as Ct;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind { Funded, PublicPaid, PublicReceived, Deposit, Paid, Received, ToOwn, FromOwn, Applied, Withdrawal,
    /// a transfer this key could not read (the auditor's read): the account's balance is not known after it
    Unread }

impl Kind {
    /// The movement it is in movement/2 (spec/movement.md), and the balance it changed (`visibility`).
    pub fn spec(self) -> Option<(&'static str, &'static str)> {
        Some(match self {
            Kind::Funded => ("funded", "public"), Kind::PublicPaid => ("paid", "public"), Kind::PublicReceived => ("received", "public"),
            Kind::Deposit => ("public to private", "private"), Kind::Paid => ("paid", "private"), Kind::Received => ("received", "private"),
            Kind::ToOwn => ("to own account", "private"), Kind::FromOwn => ("from own account", "private"),
            Kind::Withdrawal => ("private to public", "private"), Kind::Applied | Kind::Unread => return None,
        })
    }
}

impl What {
    /// The movement a step is; none for the public balance's own, and for what moves nothing.
    pub fn kind(&self) -> Option<Kind> {
        Some(match self {
            What::Deposit(_) => Kind::Deposit, What::Withdraw { .. } => Kind::Withdrawal,
            What::Out { own, .. } => if *own { Kind::ToOwn } else { Kind::Paid }, What::In { own, .. } => if *own { Kind::FromOwn } else { Kind::Received },
            What::Minted(_) | What::PublicOut { .. } | What::PublicIn { .. } | What::Applied { .. } | What::Emptied => return None,
        })
    }
}

/// One read of an amount: what was read, how, and its value (signed as the movement), or why it could not be had.
pub struct Read { pub what: &'static str, pub how: &'static str, pub value: Result<i128, String> }
/// What confirms a sum an amount is part of, and not the amount alone.
const TOTALS: [&str; 3] = ["applied to available", "pending balance", "proven balances"];
impl Read {
    pub fn of_total(&self) -> bool { TOTALS.contains(&self.what) }
    pub fn public_step(moved: Option<i128>, sign: i128) -> Read {
        Read { what: "public balance step", how: "the account's public token balance across the transaction", value: moved.map(|s| s * sign).ok_or_else(|| "the transaction does not show it".into()) }
    }
    pub fn deposit(amount: u64, moved: Option<i128>) -> Vec<Read> {
        vec![Read { what: "deposit amount", how: "the Deposit instruction (public)", value: Ok(amount as i128) }, Read::public_step(moved, -1)]
    }
    pub fn withdrawal(amount: u64, moved: Option<i128>) -> Vec<Read> {
        vec![Read { what: "withdrawal amount", how: "the Withdraw instruction (public)", value: Ok(-(amount as i128)) }, Read::public_step(moved, -1)]
    }
}

pub struct Row {
    pub time: i64, pub slot: u64, pub sig: String, pub kind: Kind,
    /// the other account's address; empty for a deposit, withdrawal or mint
    pub party: String,
    /// signed: money in positive
    pub amount: i128,
    /// the confidential balance after it (available plus pending); None once the available balance could not be read
    pub confidential: Option<i128>,
    pub reads: Vec<Read>,
    /// what the payer wrote on it: a memo, which anyone can read
    pub reference: Option<String>,
    /// a confirmation the read relies on that failed
    pub unconfirmed: Option<String>,
    /// the amount as it was sent to the mint's auditor, in an auditor's read
    pub sealed: Option<Ct>,
}

impl Row {
    /// Its `checks` (spec/movement.md), from its reads (every read here comes from one endpoint); `one_read` says why
    /// a movement read once has only the one.
    pub fn checks(&self, d: u32, one_read: &str) -> String {
        if let Some(r) = self.reads.iter().find(|r| r.value.is_err()) {
            return format!("COULD NOT READ: {} ({})", r.what, r.value.as_ref().err().unwrap());
        }
        let values: Vec<i128> = self.reads.iter().map(|r| *r.value.as_ref().unwrap()).collect();
        if values.iter().any(|v| *v != values[0]) {
            return format!("TWO READS DISAGREE: {}", self.reads.iter().zip(&values).map(|(r, v)| format!("{} {}", r.what, units(*v, d))).collect::<Vec<_>>().join(" vs "));
        }
        if let Some(why) = &self.unconfirmed { return format!("COULD NOT CONFIRM: {why}"); }
        if values.len() < 2 { return format!("ONE READ ONLY: {one_read}"); }
        if self.reads.iter().filter(|r| !r.of_total()).count() < 2 { "one read, and the total agrees" } else { "two reads agree (one source)" }.to_string()
    }
}

/// The account as the chain holds it at one slot, decrypted with the owner's keys.
pub struct Account { pub mint: String, pub confidential: bool, pub elgamal: [u8; 32],
    pub available: Option<u64>, pub pending: Option<i128> }

pub struct Scan { pub rows: Vec<Row>, pub decimals: u32, pub chain: Account,
    /// what it was read from: the account, its steps, 
    pub history: Public,
    /// the replay's balances, to set against the chain's
    pub available: Option<u64>, pub pending: i128 }

pub fn scan(url: &str, keys: &OwnerKeys, account: &str) -> Res<Scan> {
    let mut p = steps::account(url, account)?;
    let ct = p.confidential();
    let chain = Account {
        mint: p.mint.clone(),
        confidential: ct.is_some(), elgamal: ct.and_then(|v| v.get(ELGAMAL_PUBKEY..ELGAMAL_PUBKEY + 32)).and_then(|b| b.try_into().ok()).unwrap_or([0; 32]),
        available: ct.and_then(|v| aes_decrypt(&keys.aes, v.get(DECRYPTABLE..DECRYPTABLE + AE)?)),
        pending: ct.and_then(|v| Some(eg_decrypt_parts(&keys.elgamal, v.get(PENDING_LO..PENDING_LO + 64)?, v.get(PENDING_HI..PENDING_HI + 64)?)? as i128)),
    };
    if chain.confidential && chain.elgamal != pubkey(&keys.elgamal) {
        return Err(refusal("material-refused", "these keys are not this account's: its ElGamal key is another"));
    }
    let decimals = crate::chain::mint(url, &chain.mint)?.1.decimals;
    p.fetch(url, account)?;

    let (mut available, mut pending): (Option<u64>, i128) = (Some(0), 0);
    let mut rows: Vec<Row> = Vec::new();
    let mut waiting: Vec<usize> = Vec::new();   // deposits and payments in, until the pending balance is applied
    for Step { time, slot, sig, what, reference, public: moved } in &p.steps {
        let row = |kind: Kind, party: String, amount: i128, available: Option<u64>, pending: i128, reads: Vec<Read>|
            Row { time: *time, slot: *slot, sig: sig.clone(), kind, party, amount, confidential: available.map(|a| a as i128 + pending), reads, reference: reference.clone(), unconfirmed: None, sealed: None };
        let public_step = |sign: i128| Read::public_step(*moved, sign);
        let step = |left: Option<u64>| match (available, left) { (Some(b), Some(n)) if b >= n => Ok(-((b - n) as i128)), _ => Err("the available balance does not decrypt".to_string()) };
        match what {
            What::Minted(amt) => {
                let amt = *amt as i128;
                rows.push(row(Kind::Funded, String::new(), amt, available, pending, vec![
                    Read { what: "minted amount", how: "the MintTo instruction (public)", value: Ok(amt) }, public_step(1)]));
            }
            What::PublicOut { to, amount } | What::PublicIn { from: to, amount } => {
                let out = matches!(what, What::PublicOut { .. });
                let amt = *amount as i128 * if out { -1 } else { 1 };
                rows.push(row(if out { Kind::PublicPaid } else { Kind::PublicReceived }, to.clone(), amt, available, pending, vec![
                    Read { what: "transfer amount", how: "the instruction (public)", value: Ok(amt) }, public_step(1)]));
            }
            What::Deposit(amount) => {
                let amt = *amount as i128;
                pending += amt;
                waiting.push(rows.len());
                rows.push(row(Kind::Deposit, String::new(), amt, available, pending, Read::deposit(*amount, *moved)));
            }
            What::Out { to, own, left, sent } => {
                let left = aes_decrypt(&keys.aes, left);
                let (step, proof) = (step(left), opened(sent, keys).map(|p| -(p as i128)));
                available = left;
                let amount = step.clone().or(proof.clone()).unwrap_or(0);
                rows.push(row(if *own { Kind::ToOwn } else { Kind::Paid }, to.clone(), amount, available, pending, vec![
                    Read { what: "balance step", how: "the available balance before and after, decrypted with the AES key", value: step },
                    Read { what: "proof amount", how: "the transfer's amount in its proof, decrypted with the ElGamal key (the sender's handle)", value: proof }]));
            }
            What::In { from, own, sent } => {
                let proof = opened(sent, keys).map(|p| p as i128);
                let amount = *proof.as_ref().unwrap_or(&0);
                pending += amount;
                waiting.push(rows.len());
                let how = if sent.as_ref().is_ok_and(|s| s.fee.is_some()) { "the transfer's amount less the mint's fee, both in its proofs, decrypted with the ElGamal key (the recipient's handle)" }
                    else { "the transfer's amount in its proof, decrypted with the ElGamal key (the recipient's handle)" };
                rows.push(row(if *own { Kind::FromOwn } else { Kind::Received }, from.clone(), amount, available, pending, vec![
                    Read { what: "transfer amount", how, value: proof }]));
            }
            What::Applied { now } => {
                let new = aes_decrypt(&keys.aes, now);
                let rise = match (available, new) { (Some(b), Some(n)) if n >= b => Some((n - b) as i128), _ => None };
                confirm(&mut rows, &waiting, rise, pending, "applied to available", "the available balance rose by the pending total when it was applied",
                    "the available balance does not decrypt", |r, p| format!("the available balance rose by {} when the pending balance was applied; what was waiting adds up to {}", units(r, decimals), units(p, decimals)));
                waiting.clear();
                pending = 0;
                available = new;
                rows.push(row(Kind::Applied, String::new(), 0, available, pending, vec![
                    Read { what: "applied to available", how: "the available balance's rise", value: rise.ok_or_else(|| "does not decrypt".to_string()) }]));
            }
            What::Withdraw { amount, left } => {
                let left = aes_decrypt(&keys.aes, left);
                let step = step(left);
                available = left;
                let mut reads = Read::withdrawal(*amount, *moved);
                reads.insert(1, Read { what: "balance step", how: "the available balance before and after, decrypted with the AES key", value: step });
                rows.push(row(Kind::Withdrawal, String::new(), -(*amount as i128), available, pending, reads));
            }
            // it was empty already: the network takes nothing else for empty
            What::Emptied => available = Some(0),
        }
    }
    // what is still waiting must be the pending balance on the chain
    confirm(&mut rows, &waiting, chain.pending, pending, "pending balance", "the account's pending balance on the chain, decrypted with the ElGamal key",
        "the pending balance on the chain does not decrypt", |c, p| format!("the pending balance on the chain is {}; what is waiting adds up to {}", units(c, decimals), units(p, decimals)));
    Ok(Scan { rows, decimals, chain, history: p, available, pending })
}

/// Confirm what waited in the pending balance against one figure the chain gives for all of it (an apply's rise, or the
/// pending balance itself): each payment in gains that read; a figure that differs leaves every one unconfirmed.
fn confirm(rows: &mut [Row], waiting: &[usize], figure: Option<i128>, pending: i128, what: &'static str, how: &'static str,
           unreadable: &str, differs: impl Fn(i128, i128) -> String) {
    for &i in waiting {
        let r = &mut rows[i];
        match figure {
            Some(f) if f == pending => if r.kind != Kind::Deposit { r.reads.push(Read { what, how, value: Ok(r.amount) }) },
            Some(f) => r.unconfirmed = Some(differs(f, pending)),
            None => if r.kind != Kind::Deposit { r.reads.push(Read { what, how, value: Err(unreadable.to_string()) }) } else { r.unconfirmed = Some(unreadable.to_string()) },
        }
    }
}

/// What a transfer moves in this account's balance, decrypted with its key: the amount, less the mint's fee where money came in.
pub fn opened(sent: &Result<Sent, String>, keys: &OwnerKeys) -> Result<u64, String> {
    let s = sent.as_ref().map_err(Clone::clone)?;
    if s.key != pubkey(&keys.elgamal) { return Err("the proof is for another key".into()); }
    let both = |lo, hi, what: &str| parts(&keys.elgamal, lo, hi).ok_or_else(|| format!("the proof's {what} does not decrypt"));
    let fee = match &s.fee { Some((lo, hi)) => both(lo, hi, "fee")?, None => 0 };
    both(&s.lo, &s.hi, "amount")?.checked_sub(fee).ok_or_else(|| "the mint's fee is more than the amount".into())
}
