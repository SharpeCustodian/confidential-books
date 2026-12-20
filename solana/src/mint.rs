//! A mint's confidential history: every confidential instruction on it since it was made, as anyone can fetch them. It is the
//! same for every auditor and every account, so it can be kept between reads (spec/history.md): amounts stay encrypted in it.

use crate::chain::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use cbooks_core::history::History;
use serde_json::{json, Value};
use std::path::Path;

/// One confidential instruction on a mint. `step` is how far its first account's public balance moved in the transaction,
/// kept for a deposit or a withdrawal; `memo` what the payer wrote on a transfer, as public as the rest.
pub struct Call { pub time: i64, pub slot: u64, pub sig: String, pub accounts: Vec<String>, pub data: Vec<u8>, pub step: Option<i128>, pub memo: Option<String> }

impl Call {
    fn json(&self) -> Value {
        json!({ "slot": self.slot, "time": self.time, "sig": self.sig, "accounts": self.accounts, "data": B64.encode(&self.data), "step": self.step.map(|s| s.to_string()), "memo": self.memo })
    }
    fn from(v: &Value) -> Option<Call> {
        Some(Call { slot: v["slot"].as_u64()?, time: v["time"].as_i64()?, sig: v["sig"].as_str()?.into(), accounts: v["accounts"].as_array()?.iter().map(|a| a.as_str().map(String::from)).collect::<Option<_>>()?,
            data: B64.decode(v["data"].as_str()?).ok()?, step: match &v["step"] { Value::Null => None, s => Some(s.as_str()?.parse().ok()?) }, memo: v.get("memo")?.as_str().map(String::from) })
    }
}

/// The confidential instructions on a mint in one transaction, those a program called included.
fn calls_in(tx: &Tx, sig: &str, mint: &str) -> Vec<Call> {
    tx.ixs.iter().enumerate().filter(|(_, ix)| ix.program == TOKEN_2022 && ix.data.len() >= 2 && ix.data[0] == CT).filter_map(|(i, ix)| {
        let at = match ix.data[1] { CT_INITIALIZE_MINT | CT_UPDATE_MINT => 0, CT_DEPOSIT | CT_WITHDRAW | CT_TRANSFER | CT_TRANSFER_WITH_FEE => 1, _ => return None };
        (ix.accounts.get(at).map(String::as_str) == Some(mint)).then(|| Call { time: tx.time, slot: tx.slot, sig: sig.into(), accounts: ix.accounts.clone(), data: ix.data.clone(),
            step: if matches!(ix.data[1], CT_DEPOSIT | CT_WITHDRAW) { tx.token_step(&ix.accounts[0]) } else { None },
            memo: if matches!(ix.data[1], CT_TRANSFER | CT_TRANSFER_WITH_FEE) { tx.memo(i) } else { None } })
    }).collect()
}

/// An endpoint lists an address's transactions a moment after their block is final, and a transaction missed would be missed
/// for good: what is kept is this many slots, some two minutes, behind the newest.
const SETTLED: u64 = 300;
/// Transactions to a mark: what a run that is cut off can lose.
const A_MARK: usize = 100;

/// Every confidential instruction on the mint up to slot `to`, oldest first: from the history kept in `state`, as far as it
/// reaches, and from the network after that.
pub fn mint_calls(url: &str, network: &str, mint: &str, to: u64, state: Option<&Path>) -> Res<Vec<Call>> {
    let mut all = Vec::new();
    let mut after = None;
    if let Some(state) = state {
        let mut kept = open(url, network, mint, state)?;
        all = kept.items()?.iter().map(Call::from).collect::<Option<Vec<_>>>().ok_or_else(|| refusal("internal", "a kept instruction is not one"))?;
        bring(url, mint, &mut kept, to, &mut |calls| all.extend(calls))?;
        after = kept.through().map(|t| t.0);
        // another process is keeping the file: what was read just now is here, and not in it
        if !kept.ours() { if let Some(c) = all.last() { after = after.max(Some(c.slot)); } }
        all.retain(|c| c.slot <= to);
    }
    for some in signatures(url, mint, after, to)?.chunks(A_MARK) {
        for (tx, (sig, _)) in Tx::fetch_all(url, some)?.iter().zip(some) { all.extend(calls_in(tx, sig, mint)); }
    }
    Ok(all)
}

/// Bring the history kept in `state` up to the network's present. Returns the slot it reaches, and how many instructions were
/// added. Where another process is keeping it, this says how far that one is.
pub fn sync(url: &str, network: &str, mint: &str, state: &Path) -> Res<(u64, usize)> {
    let (tip, _) = crate::chain::mint(url, mint)?;
    let mut kept = open(url, network, mint, state)?;
    let mut added = 0;
    if kept.ours() { bring(url, mint, &mut kept, tip, &mut |calls| added += calls.len())?; } else { eprintln!("{mint}: another process is keeping this history"); }
    Ok((kept.through().map(|t| t.0).unwrap_or(0), added))
}

/// The kept history of a mint, if the network still holds its last block: a network is named by its first block's hash, so
/// another network's history is not found here, but an endpoint can be behind.
fn open(url: &str, network: &str, mint: &str, state: &Path) -> Res<History> {
    let (mut kept, _) = History::open(state, network, mint, || Ok::<_, Refusal>((0, true)))?;
    if let Some((through, hash)) = kept.through().cloned() {
        let last = rpc(url, "getSlot", json!([{"commitment": COMMITMENT}]))?.as_u64().unwrap_or(0);
        if last < through { return Err(refusal("endpoint-failed", format!("the endpoint is at slot {last}, behind the kept history, which reaches {through}"))); }
        if block_hash(url, through)?.is_some_and(|h| h != hash) { kept.reset()?; }
    }
    Ok(kept)
}

/// Fetch what the file lacks, up to what may be kept before `tip`, marking it as it goes.
fn bring(url: &str, mint: &str, kept: &mut History, tip: u64, each: &mut dyn FnMut(Vec<Call>)) -> Res<()> {
    let after = kept.through().map(|t| t.0);
    let Some((to, hash)) = tip.checked_sub(SETTLED).map(|t| block_before(url, t)).transpose()?.flatten().filter(|(to, _)| after.map_or(true, |a| *to > a)) else { return Ok(()) };
    let sigs = signatures(url, mint, after, to)?;
    let (mut i, mut waiting) = (0, Vec::new());
    while i < sigs.len() {
        // a slot is kept whole
        let mut end = (i + A_MARK).min(sigs.len());
        while end < sigs.len() && sigs[end].1 == sigs[end - 1].1 { end += 1; }
        let calls: Vec<Call> = Tx::fetch_all(url, &sigs[i..end])?.iter().zip(&sigs[i..end]).flat_map(|(tx, (sig, _))| calls_in(tx, sig, mint)).collect();
        waiting.extend(calls.iter().map(Call::json));
        each(calls);
        if end < sigs.len() {
            // no mark where the endpoint no longer keeps that block: the next one covers these too
            if let Some(h) = block_hash(url, sigs[end - 1].1)? { kept.append(&waiting, sigs[end - 1].1, &h)?; waiting.clear(); }
            eprintln!("{mint}: {end} of {} transactions read, to slot {} of {to}", sigs.len(), sigs[end - 1].1);
        }
        i = end;
    }
    Ok(kept.append(&waiting, to, &hash)?)
}
