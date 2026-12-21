//! What a view key finds among a program's calls: the account's records, its payments in and out, and what is unspent.
//!
//! Each call is opened on its own first (does this key own a record it made, did this account call it, what did it enter):
//! the slow part, shared among the processor's cores. The books are then kept in order, from one call to the next.

use super::chain::Call;
use super::N;
use crate::{units, utc};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use snarkvm_console::account::{Address, GraphKey, ViewKey};
use snarkvm_console::network::Network;
use snarkvm_console::program::{compute_function_id, Ciphertext, Entry, Identifier, Literal, Plaintext, Record};
use snarkvm_console::types::{Field, U16};
use snarkvm_ledger_block::{Input, Output};
use std::collections::{HashMap, HashSet};
use std::str::FromStr;

/// An amount, in whichever of the two types a token keeps it.
fn number_of(p: &Plaintext<N>) -> Option<u128> {
    match p { Plaintext::Literal(Literal::U64(v), _) => Some(**v as u128), Plaintext::Literal(Literal::U128(v), _) => Some(**v), _ => None }
}
fn addr_of(p: &Plaintext<N>) -> Option<Address<N>> { if let Plaintext::Literal(Literal::Address(a), _) = p { Some(*a) } else { None } }

/// What a program's source says of its records: which of them is its money, and which of them each function gives. A token can
/// have others beside it: USDCx keeps a copy of each payment for an investigator, with the amount in it, and a credential, with
/// none. An upgrade can add to a program and cannot change this of what it had.
pub struct Records { money: String, gives: HashMap<String, Vec<String>> }
impl Records {
    /// `named`: the record that holds the money, where the owner of the read says it.
    pub fn of(source: &str, named: Option<&str>) -> Result<Records, String> {
        let (mut amounts, mut gives): (Vec<String>, HashMap<String, Vec<String>>) = (Vec::new(), HashMap::new());
        let mut within = ("", "");
        for line in source.lines() {
            if !line.starts_with(' ') { within = line.trim_end_matches(':').split_once(' ').unwrap_or_default(); }
            let words: Vec<&str> = line.trim().trim_end_matches(';').split_whitespace().collect();
            match (within, words.as_slice()) {
                (("record", name), ["amount", "as", _]) => amounts.push(name.into()),
                (("function", name), ["output", _, "as", what]) => gives.entry(name.into()).or_default().push(what.strip_suffix(".record").unwrap_or_default().into()),
                _ => {}
            }
        }
        let has = |n: &str| amounts.iter().any(|a| a == n);
        let money = match named { Some(n) if has(n) => n, Some(n) => return Err(format!("it has no record {n} with an amount")), None if has("Token") => "Token",
            None if amounts.len() == 1 => &amounts[0], None if amounts.is_empty() => return Err("none of its records has an amount".into()),
            None => return Err(format!("say which of its records is the money, with the setting \"record\": {}", amounts.join(", "))) }.to_string();
        Ok(Records { money, gives })
    }
    fn is_money(&self, function: &str, output: usize) -> bool { self.gives.get(function).and_then(|g| g.get(output)).is_some_and(|r| *r == self.money) }
}

/// A row of the books. `reads`: what was read, how, and its value (signed), where it could be had.
pub struct Row { pub height: u32, pub time: String, pub balance: i128, pub tx: String, pub movement: &'static str, pub party: String, pub amount: i128, pub checks: String,
    pub reads: Vec<(String, String, Option<i128>)> }

/// Everything the view key finds of one program's records: each movement, the running balance, the unspent records at the
/// end, and the network fees the account's own transactions paid (in credits). `whole` is false where the account spent a
/// record made before block `from`, the first of the calls given: its balance is then not known.
pub struct Scan { pub rows: Vec<Row>, pub running: i128, pub unspent: i128, pub fees: Vec<(String, String, u64)>, pub whole: bool }

/// One call, opened with the view key.
struct Opened {
    /// the account made this call
    called: bool,
    /// the tags of the records it spent, whoever owned them
    spent: Vec<Field<N>>,
    /// the account's records of money it made, the account's records of anything else, and who sent them, where the call says
    made: Vec<(Field<N>, i128)>, beside: Vec<Field<N>>, sender: Option<Address<N>>,
    /// what the account entered, where it called: the first address, and the first amount
    to: Option<Address<N>>, entered: Option<i128>,
}

fn open(c: &Call, vk: &ViewKey<N>, sk_tag: Field<N>, records: &Records, token: Option<Field<N>>) -> Result<Opened> {
    let tr = &c.transition;
    let (amount_id, token_id) = (Identifier::<N>::from_str("amount")?, Identifier::<N>::from_str("token_id")?);
    let large = |n: u128| i128::try_from(n).map_err(|_| anyhow!("an amount in {} is larger than any balance", c.tx));
    // only the caller's view key gives the transition view key its commitment was made from
    let tvk = (*tr.tpk() * **vk).to_x_coordinate();
    let called = N::hash_psd2(&[tvk])? == *tr.tcm();
    let spent = tr.inputs().iter().filter_map(|i| if let Input::Record(_, tag) = i { Some(*tag) } else { None }).collect();
    let (mut made, mut beside, mut sender) = (Vec::new(), Vec::new(), None);
    for (i, output) in tr.outputs().iter().enumerate() {
        let Output::Record(commitment, _, Some(rec), _) = output else { continue };
        if !rec.is_owner(vk) { continue; }
        let (plain, tag) = (rec.decrypt(vk)?, Record::<N, Plaintext<N>>::tag(sk_tag, *commitment)?);
        let another = token.is_some_and(|want| !matches!(plain.data().get(&token_id), Some(Entry::Private(Plaintext::Literal(Literal::Field(f), _)) | Entry::Public(Plaintext::Literal(Literal::Field(f), _))) if *f == want));
        // a record of something else, or of another token held in the same program: known when it is spent, and no money here
        if another || !records.is_money(&tr.function_name().to_string(), i) { beside.push(tag); continue; }
        let amount = match plain.data().get(&amount_id) { Some(Entry::Private(p)) | Some(Entry::Public(p)) | Some(Entry::Constant(p)) => number_of(p), _ => None }
            .ok_or(anyhow!("record without an amount"))?;
        made.push((tag, large(amount)?));
        if let Ok(Some(s)) = output.decrypt_sender_ciphertext(vk) { sender = Some(s); }
    }
    let mut entered: Vec<Plaintext<N>> = Vec::new();
    if called {
        // the account's own inputs: those in the open, and the private ones, decrypted with the transition view key
        let function_id = compute_function_id(&U16::<N>::new(N::ID), tr.program_id(), tr.function_name())?;
        for (i, input) in tr.inputs().iter().enumerate() {
            match input {
                Input::Public(_, Some(p)) => entered.push(p.clone()),
                Input::Private(_, Some(c)) => entered.push(Ciphertext::decrypt_symmetric(c, N::hash_psd4(&[function_id, tvk, Field::from_u16(i as u16)])?)?),
                _ => {}
            }
        }
    }
    Ok(Opened { called, spent, made, beside, sender, to: entered.iter().find_map(addr_of), entered: entered.iter().find_map(number_of).map(large).transpose()? })
}

pub fn scan(calls: &[Call], vk: &ViewKey<N>, records: &Records, token: Option<Field<N>>, from: u32, d: u32) -> Result<Scan> {
    let (sk_tag, me) = (GraphKey::try_from(vk)?.sk_tag(), Address::<N>::try_from(vk)?);
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let opened: Vec<Result<Vec<Opened>>> = std::thread::scope(|s| {
        let hs: Vec<_> = calls.chunks(calls.len().div_ceil(cores).max(1)).map(|some| s.spawn(move || some.iter().map(|c| open(c, vk, sk_tag, records, token)).collect())).collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow!("a call could not be opened")))).collect()
    });
    let opened = opened.into_iter().collect::<Result<Vec<_>>>()?.into_iter().flatten();

    // every record of the account's so far: what is in it, or none where it is no money
    let (mut owned, mut spent_tags): (HashMap<Field<N>, Option<i128>>, HashSet<Field<N>>) = (HashMap::new(), HashSet::new());
    let (mut rows, mut fees): (Vec<Row>, Vec<(String, String, u64)>) = (Vec::new(), Vec::new());
    let (mut running, mut whole) = (0i128, true);
    for (c, o) in calls.iter().zip(opened) {
        let known: Vec<Option<i128>> = o.spent.iter().filter_map(|t| owned.get(t).copied()).collect();
        let ours: Vec<i128> = known.iter().flatten().copied().collect();
        spent_tags.extend(o.spent.iter().filter(|t| owned.contains_key(t)).copied());
        owned.extend(o.made.iter().map(|(t, a)| (*t, Some(*a))).chain(o.beside.iter().map(|t| (*t, None))));
        // all the records it spent are the account's where the account called it: one not known was made before these calls
        let unseen = o.called && known.len() < o.spent.len();
        whole &= !unseen;
        // it made the transaction, whatever that moved: splitting a record costs a fee too
        if o.called && !fees.last().is_some_and(|f: &(String, String, u64)| f.1 == c.tx) { fees.push((utc(c.time), c.tx.clone(), c.fee)); }
        // what the account has more by, or less: nothing, where it only joined its records or split one
        let gained = o.made.iter().map(|m| m.1).sum::<i128>() - ours.iter().sum::<i128>();
        if !unseen && gained == 0 { continue; }
        let (time, own) = (utc(c.time), o.to == Some(me));
        let who = |a: Option<Address<N>>| a.map(|a| a.to_string());
        let mut row = |movement: &'static str, party: String, amount: i128, checks: String, reads| {
            running += amount;
            rows.push(Row { height: c.height, time: time.clone(), balance: running, tx: c.tx.clone(), movement, party, amount, checks, reads });
        };
        if !unseen && gained > 0 {
            let party = who(o.sender.filter(|s| *s != me)).unwrap_or_else(|| if o.called { String::new() } else { "hidden".into() });
            let movement = if o.called && own { "public to private" } else { "received" };
            row(movement, if movement == "public to private" { String::new() } else { party }, gained, String::new(),
                vec![("record received".to_string(), "the record's amount, decrypted with the view key".to_string(), Some(gained))]);
            continue;
        }
        let (entered, left) = (o.entered.map(|x| -x), (!unseen).then_some(gained));
        let checks = match (entered, left) {
            (_, None) => format!("COULD NOT READ: a record it spent, made before block {from}, where this read begins"),
            (Some(x), Some(y)) if x == y => "two reads agree (one source)".to_string(),
            (Some(x), Some(y)) => format!("TWO READS DISAGREE: entered {} vs spent minus change {}", units(-x, d), units(-y, d)),
            (None, Some(_)) => String::new(),
        };
        let reads = [("amount entered", "the transition's own input: in the open, or decrypted with its transition view key (from the account's view key)", entered),
            ("records spent less change", "the account's records the transition spent, less the change it made", left)];
        row(if own { "private to public" } else { "paid" }, if own { String::new() } else { who(o.to).unwrap_or_default() }, left.or(entered).unwrap_or(0), checks,
            reads.into_iter().filter(|r| r.2.is_some()).map(|(what, how, x)| (what.to_string(), how.to_string(), x)).collect());
    }
    let unspent = owned.iter().filter(|(t, _)| !spent_tags.contains(t)).filter_map(|(_, a)| *a).sum();
    Ok(Scan { rows, running, unspent, fees, whole })
}

/// What confirms a sum, and not an amount alone.
const TIES: &str = "closing balance";
/// One row as a movement/2 record (spec/movement.md). A payment out has its two reads; a record received has one, and
/// the closing tie-out (the movements add up to the unspent records) is its second.
pub fn movement(r: &Row, s: &Scan, d: u32, network: &str, account: &str, asset: &str, grant: &str, source: &str) -> Value {
    let ties = s.running == s.unspent;
    let units = |x: i128| units(x, d);
    let mut reads = r.reads.clone();
    if reads.len() == 1 {
        reads.push((TIES.into(), "the movements added up equal the account's unspent records".into(), if ties { Some(r.amount) } else { None }));
    }
    let values: Vec<Option<i128>> = reads.iter().map(|x| x.2).collect();
    let checks = if r.checks.starts_with("COULD NOT READ") || r.checks.starts_with("TWO READS DISAGREE") { r.checks.clone() }
        else if !s.whole && r.reads.len() == 1 { "COULD NOT CONFIRM: the account spent records made before this read begins, so its balance is not known".into() }
        else if values.iter().any(|v| v.is_none()) { "COULD NOT CONFIRM: the closing balance does not tie out".into() }
        else if values.iter().all(|v| *v == values[0]) { if r.reads.len() == 1 { "one read, and the total agrees" } else { "two reads agree (one source)" }.to_string() }
        else { format!("TWO READS DISAGREE: {}", reads.iter().map(|x| format!("{} {}", x.0, x.2.map(units).unwrap_or_default())).collect::<Vec<_>>().join(" vs ")) };
    // a read that could not be had is left out (never given the movement's amount): `checks` says what could not be read
    let read_json = |x: &(String, String, Option<i128>)| x.2.map(|v| { let mut one = json!({ "what": x.0, "how": x.1, "amount": units(v), "source": source }); if x.0 == TIES { one["of"] = json!("total"); } one });
    json!({
        "version": "movement/2", "network": network, "rail": "aleo", "family": "view", "account": format!("{network}:{account}"), "asset": asset,
        "time_utc": r.time, "block": r.height.to_string(), "transaction": r.tx, "movement": r.movement, "visibility": "private",
        "party": r.party, "amount": units(r.amount), "balance_after": if s.whole { units(r.balance) } else { String::new() }, "matched": "-", "grant": grant,
        "reads": reads.iter().filter_map(read_json).collect::<Vec<_>>(), "checks": checks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    /// The shape of USDCx: a token, a copy of each payment for an investigator, and a credential.
    const USDCX: &str = "program t.aleo;\n\nmapping balances:\n    key as address.public;\n    value as u128.public;\n\nrecord Token:\n    owner as address.private;\n    amount as u128.private;\n\nrecord Copy:\n    owner as address.private;\n    amount as u128.private;\n    sender as address.private;\n\nrecord Credentials:\n    owner as address.private;\n    root as field.private;\n
closure c:\n    input r0 as u128;\n    output r0 as u128;\n\nfunction pay:\n    input r0 as address.private;\n    input r1 as u128.private;\n    input r2 as Token.record;\n    output r5 as Copy.record;\n    output r6 as Token.record;\n    output r7 as Token.record;\n    output r8 as Credentials.record;\n    output r9 as t.aleo/pay.future;\n\nfinalize pay:\n    input r0 as u128.public;\n";
    #[test]
    fn a_programs_money_is_one_of_its_records() {
        let r = Records::of(USDCX, None).unwrap();
        assert_eq!([0, 1, 2, 3, 4, 5].map(|i| r.is_money("pay", i)), [false, true, true, false, false, false]);
        assert!(!r.is_money("c", 0) && !r.is_money("no such function", 0));
        assert!(Records::of(USDCX, Some("Copy")).unwrap().is_money("pay", 0));
        let unnamed = USDCX.replace("Token", "Coin");
        assert_eq!(Records::of(&unnamed, None).err().unwrap(), "say which of its records is the money, with the setting \"record\": Coin, Copy");
        assert!(Records::of(&unnamed, Some("Coin")).unwrap().is_money("pay", 1));
        assert_eq!(Records::of(&unnamed, Some("Token")).err().unwrap(), "it has no record Token with an amount");
        assert_eq!(Records::of(&USDCX.replace("amount", "microcredits"), None).err().unwrap(), "none of its records has an amount");
        let one = USDCX.replace("Token", "Coin").replacen("record Copy:\n    owner as address.private;\n    amount", "record Copy:\n    owner as address.private;\n    value", 1);
        assert!(Records::of(&one, None).unwrap().is_money("pay", 2), "the only one with an amount");
    }
}
