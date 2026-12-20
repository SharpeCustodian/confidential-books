//! THE AUDITOR'S READ: every confidential movement on a mint, read with the mint's auditor key. Each transfer carries
//! its amount encrypted to the auditor (low 16 bits and high 32) in the instruction itself, so the auditor reads each
//! transfer once; deposits and withdrawals are public, and read twice (the instruction, and the account's public
//! balance step). The key reads only while it is the mint's auditor: the mint's own history says when the issuer set it
//! and when it was changed, and a transfer made under another auditor (or none) is not read.
//!
//! The read replays the mint's whole history (mint.rs), since an auditor named later has to know which transfers it cannot
//! read.

use crate::chain::*;
use crate::mint::mint_calls;
use crate::owner::{Kind, Read, Row};
use crate::steps::joined;
use solana_zk_sdk::encryption::elgamal::ElGamalCiphertext as Ct;
use std::collections::HashMap;
use std::path::Path;

pub const ONE_READ: &str = "the mint's auditor reads each transfer's amount once, in the transfer itself; the balances are encrypted to their owners alone";

pub struct Scan {
    /// (account, row), oldest first: each movement, and each transfer this key could not read (Kind::Unread) in both of its
    /// accounts' histories; a row's `confidential` is the account's balance after it, while known
    pub rows: Vec<(String, Row)>,
    /// when the key was the mint's auditor: (from, until), until None while it still is
    pub windows: Vec<(i64, Option<i64>)>,
    pub decimals: u32, pub slot: u64, pub fee: bool,
}

/// What opens the amounts sent to an auditor: its key, or a proof (proof.rs). `key` is the public half, `amount` what a transfer's
/// two ciphertexts come to, the low part and the high.
pub struct Opens<'a> { pub key: [u8; 32], pub amount: &'a dyn Fn(&Ct, &Ct) -> Result<u64, String> }

/// `state`: the folder the mint's history is kept in, on the network named, where there is one.
pub fn scan(url: &str, network: &str, opens: &Opens, mint: &str, state: Option<&Path>) -> Res<Scan> {
    let (slot, m) = crate::chain::mint(url, mint)?;
    let ours = Some(opens.key);
    let mut owners = Owners::new(url);
    let (mut auditor, mut windows, mut rows): (Option<[u8; 32]>, Vec<(i64, Option<i64>)>, Vec<(String, Row)>) = (None, vec![], vec![]);
    for c in mint_calls(url, network, mint, slot, state)? {
        let (data, accts) = (&c.data, &c.accounts);
        let row = |kind: Kind, party: String, amount: i128, reads: Vec<Read>| Row { time: c.time, slot: c.slot, sig: c.sig.clone(), kind,
            party, amount, confidential: None, reads, reference: c.memo.clone(), unconfirmed: None, sealed: None };
        let public_step = || Read { what: "public balance step", how: "the account's public token balance across the transaction",
            value: c.step.map(|s| -s).ok_or_else(|| "the transaction does not show it".into()) };
        // the auditor the issuer set, or changed
        let set = match data[1] {
            CT_INITIALIZE_MINT if data.len() >= 67 => Some(key32(&data[35..67])),
            CT_UPDATE_MINT if data.len() >= 35 => Some(key32(&data[3..35])),
            _ => None,
        };
        if let Some(next) = set {
            if auditor == ours && next != ours { if let Some(w) = windows.last_mut() { w.1 = Some(c.time); } }
            if auditor != ours && next == ours { windows.push((c.time, None)); }
            auditor = next;
            continue;
        }
        match data[1] {
            CT_DEPOSIT if data.len() >= 10 => {
                let amt = u64le(&data[2..]) as i128;
                rows.push((accts[0].clone(), row(Kind::Deposit, String::new(), amt, vec![
                    Read { what: "deposit amount", how: "the Deposit instruction (public)", value: Ok(amt) }, public_step()])));
            }
            CT_WITHDRAW if data.len() >= 10 => {
                let amt = u64le(&data[2..]) as i128;
                rows.push((accts[0].clone(), row(Kind::Withdrawal, String::new(), -amt, vec![
                    Read { what: "withdrawal amount", how: "the Withdraw instruction (public)", value: Ok(-amt) }, public_step()])));
            }
            CT_TRANSFER | CT_TRANSFER_WITH_FEE if accts.len() >= 3 && data.len() >= 2 + AE + 128 => {
                let (from, to) = (accts[0].clone(), accts[2].clone());
                if auditor != ours {
                    for a in [from, to] { rows.push((a, row(Kind::Unread, String::new(), 0, vec![]))); }
                    continue;
                }
                let sealed = Ct::from_bytes(&data[2 + AE..2 + AE + 64]).zip(Ct::from_bytes(&data[2 + AE + 64..2 + AE + 128]));
                let amount = sealed.as_ref().ok_or_else(|| "the auditor's amount is not a ciphertext".to_string()).and_then(|(lo, hi)| (opens.amount)(lo, hi)).map(|a| a as i128);
                let sealed = sealed.map(|(lo, hi)| joined(&lo, &hi));
                let how = "the transfer's amount for the auditor, in the instruction, opened with the auditor key";
                let (a, b) = (owners.of(&from)?, owners.of(&to)?);
                let own = from != to && a.is_some() && a == b;
                let (out, inn) = if own { (Kind::ToOwn, Kind::FromOwn) } else { (Kind::Paid, Kind::Received) };
                let a = *amount.as_ref().unwrap_or(&0);
                rows.push((from.clone(), Row { sealed, ..row(out, to.clone(), -a, vec![Read { what: "transfer amount", how, value: amount.clone().map(|a| -a) }]) }));
                let mut received = Row { sealed, ..row(inn, from, a, vec![Read { what: "transfer amount", how, value: amount }]) };
                if m.fee { received.unconfirmed = Some("the mint charges a transfer fee: the recipient received this less the fee, which the auditor key does not read".into()); }
                rows.push((to, received));
            }
            _ => {}
        }
    }
    // each account's balance after each of its movements, from its first: known until a transfer this key could not read
    let mut running: HashMap<String, Option<i128>> = HashMap::new();
    for (acct, r) in rows.iter_mut() {
        let readable = r.kind != Kind::Unread && r.reads.iter().all(|x| x.value.is_ok());
        let bal = running.entry(acct.clone()).or_insert(Some(0));
        *bal = bal.filter(|_| readable).map(|b| b + r.amount);
        r.confidential = *bal;
    }
    Ok(Scan { rows, windows, decimals: m.decimals, slot, fee: m.fee })
}
