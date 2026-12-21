//! What an Aleo node is asked: heights and times, where a program began, and every call of one program.

use super::{N, NET};
use crate::refuse;
use anyhow::{anyhow, Result};
use cbooks_core::{history::History, pace::{asked_to_wait, Pace}};
use serde_json::{json, Value};
use snarkvm_ledger_block::{Transaction, Transition};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::str::FromStr;
use std::sync::{atomic::{AtomicBool, Ordering::Relaxed}, OnceLock};

pub const REGISTRY: &str = "token_registry.aleo";

pub fn host(url: &str) -> String { url.split("://").nth(1).unwrap_or(url).split('/').next().unwrap_or(url).to_string() }

/// Connections are kept open from one question to the next.
fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().max_idle_connections_per_host(MOST).timeout(std::time::Duration::from_secs(120)).build())
}
/// How many questions are asked at once, at most.
const MOST: usize = 8;
static PACE: Pace = Pace::new(MOST);

/// Two nodes of a request, where it gives two.
static PAIR: OnceLock<(String, String)> = OnceLock::new();
/// From here on every question is put to both, and the two must give one answer: a node that leaves a payment out, or is behind, is found
/// out by the other, and not by whoever reads the books (the same as core/endpoint.ts does on EVM chains).
pub fn confirmed_by(first: &str, other: &str) { let _ = PAIR.set((first.into(), other.into())); }
static LISTED: AtomicBool = AtomicBool::new(false);
/// What the books rest on where a list of the program's calls was read: that it is whole, which nothing else on the network shows.
pub fn listed(program: &str) -> Option<String> {
    LISTED.load(Relaxed).then(|| format!("which transactions called {program} before its newest {SETTLED} blocks is an explorer's list, and that it is whole is its word: a payment that it leaves out is not in these books. Two endpoints that each keep one are compared"))
}
/// The one answer of two nodes, each of which may tell more than this reader uses; None where there is none.
fn one_of(url: &str, a: Option<Value>, b: Option<Value>) -> Option<Option<Value>> {
    let list = |v: &Value, keep: &dyn Fn(&Value) -> Value| Value::from(v.as_array().into_iter().flatten().map(keep).collect::<Vec<_>>());
    // a transaction gives its own id from what is in it (Transaction::from_str), and no other with the same id can be given for it
    let block = |b: &Value| json!([b["block_hash"], b["header"]["metadata"]["height"], b["header"]["metadata"]["timestamp"], list(&b["transactions"], &|t| json!([t["status"], t["transaction"]["id"]]))]);
    let says = |v: &Value| if url.contains("/blocks?") { list(v, &block) } else if url.contains(&format!("{NET}/block/")) && v.is_object() { block(v) } else if url.contains(&format!("{NET}/transaction/")) { v["id"].clone() }
        else if url.contains("/latest-calls/") { json!([list(&v["calls"], &|c| json!([c["block_number"], c["transaction_id"], c["status"], c["block_timestamp"]])), v["next_cursor"]["block_number"], v["next_cursor"]["transition_id"]]) } else { v.clone() };
    match (&a, &b) {
        // the height both have reached
        (Some(x), Some(y)) if url.ends_with("/block/height/latest") => { let (m, n) = (x.as_i64()?, y.as_i64()?); Some(if m <= n { a } else { b }) }
        (Some(x), Some(y)) => (says(x) == says(y)).then_some(a),
        (None, None) => Some(None),
        // not every node keeps a list of a program's calls: the one that does is taken at its word, which the read says (`listed_by`)
        _ if url.contains("/latest-calls/") => Some(a.or(b)),
        _ => None,
    }
}
/// One question, to the node or to both. None where there is no such thing, or no such question.
fn ask(url: &str) -> Result<Option<Value>> {
    if url.contains("/latest-calls/") { LISTED.store(true, Relaxed); }
    let Some((first, other)) = PAIR.get().filter(|(first, _)| url.starts_with(first.as_str())) else { return ask_one(url) };
    let theirs = format!("{other}{}", &url[first.len()..]);
    for wait in [1, 2, 4, 0] {
        let (a, b) = std::thread::scope(|s| { let b = s.spawn(|| ask_one(&theirs)); (ask_one(url), b.join().unwrap_or_else(|e| std::panic::resume_unwind(e))) });
        if let Some(answer) = one_of(url, a?, b?) { return Ok(answer); }
        std::thread::sleep(std::time::Duration::from_secs(wait));                // one of them can be a moment behind
    }
    Err(refuse("endpoint-failed", format!("{} and {} do not give the same answer to {}: one of them is wrong or behind, and nothing says which. Read again, or with another", host(first), host(other), url.split(NET).last().unwrap_or(""))))
}
/// One question to one node, asked again while it is busy or briefly unreachable; any other failure stops the read.
fn ask_one(url: &str) -> Result<Option<Value>> {
    let (mut wait, mut tries) = (std::time::Duration::from_secs(1), 0);
    loop {
        let mut asked = std::time::Duration::ZERO;
        let failed = |why: String| refuse("endpoint-failed", format!("{} did not answer {}: {why}", host(url), url.split(NET).last().unwrap_or("")));
        let (again, why) = match agent().get(url).call() {
            Ok(r) => return r.into_json().map(Some).map_err(|_| failed("the answer is not JSON".into())),
            Err(ureq::Error::Status(400 | 404, _)) => return Ok(None),
            Err(ureq::Error::Status(code, r)) => { if code == 429 { PACE.refused(); asked = asked_to_wait(r.header("retry-after")); } (matches!(code, 429 | 500 | 502 | 503 | 504), format!("HTTP {code}")) }
            Err(ureq::Error::Transport(t)) => (t.kind() == ureq::ErrorKind::Io, t.kind().to_string()),
        };
        tries += 1;
        if !again || tries > 6 { return Err(failed(why)); }
        std::thread::sleep(wait.max(asked));
        wait = (wait * 2).min(std::time::Duration::from_secs(60));
    }
}
pub fn get(url: &str) -> Result<Value> { ask(url)?.ok_or_else(|| refuse("endpoint-failed", format!("{} has no {}", host(url), url.split(NET).last().unwrap_or("")))) }
pub fn number(v: &Value, what: &str) -> Result<i64> { v.as_i64().ok_or_else(|| refuse("endpoint-failed", format!("the node gave no {what}"))) }
pub fn latest_height(node: &str) -> Result<u32> { Ok(number(&get(&format!("{node}/{NET}/block/height/latest"))?, "latest height")? as u32) }
/// A block's time and hash.
pub fn block(node: &str, height: u32) -> Result<(i64, String)> {
    let b = get(&format!("{node}/{NET}/block/{height}"))?;
    Ok((number(&b["header"]["metadata"]["timestamp"], "block's time")?, b["block_hash"].as_str().ok_or_else(|| refuse("endpoint-failed", "the node gave a block without its hash"))?.into()))
}

/// The block a program first came to be in: no record of it is older. An upgraded program has an edition for each time it
/// was deployed, and an edition may have been amended since: its records go back to the original of the first. A program
/// the network began with was never deployed.
pub fn deployed_at(node: &str, program: &str) -> Result<u32> {
    let find = format!("{node}/{NET}/find/transactionID/deployment/{program}");
    let first = match ask(&format!("{find}/0/original"))? { Some(tx) => Some(tx), None => ask(&format!("{find}/0"))? };
    let Some(tx) = first.as_ref().and_then(|t| t.as_str()) else {
        // no first edition: the network's own programs have none at all
        return if ask(&find)?.is_some_and(|t| t.is_string()) { Err(refuse("endpoint-failed", format!("the node does not say where {program} was first deployed: give history_from"))) } else { Ok(0) };
    };
    let hash = get(&format!("{node}/{NET}/find/blockHash/{tx}"))?;
    let hash = hash.as_str().ok_or_else(|| refuse("endpoint-failed", format!("the node does not say which block deployed {program}")))?;
    Ok(number(&get(&format!("{node}/{NET}/height/{hash}"))?, "height for the deployment's block")? as u32)
}
/// A program's source, as the network holds it.
pub fn source(node: &str, program: &str) -> Result<String> {
    get(&format!("{node}/{NET}/program/{program}"))?.as_str().map(String::from).ok_or_else(|| refuse("endpoint-failed", format!("the node gave no source for {program}")))
}
/// A token's decimals as Aleo's token registry holds them.
pub fn registered_decimals(node: &str, token: &str) -> Result<u32> {
    let entry = get(&format!("{node}/{NET}/program/{REGISTRY}/mapping/registered_tokens/{token}"))?;
    entry.as_str().and_then(|s| s.split("decimals:").nth(1)?.trim().split("u8").next()?.trim().parse().ok())
        .ok_or_else(|| refuse("request-invalid", format!("{token} is not a token in {REGISTRY}")))
}

/// One accepted call of a program: its transition, and where and when it happened. `fee` is the transaction's, in
/// millionths of a credit.
pub struct Call { pub height: u32, pub time: i64, pub tx: String, pub fee: u64, pub transition: Transition<N> }
impl Call {
    fn json(&self) -> Result<Value> {
        Ok(json!({ "height": self.height, "time": self.time, "tx": self.tx, "fee": self.fee, "transition": serde_json::to_value(&self.transition)? }))
    }
    /// A transition is rebuilt from its parts and must give its own id: one altered in the file does not load.
    fn from(mut v: Value) -> Result<Call> {
        let broken = || anyhow!("a kept call is not one");
        Ok(Call { height: v["height"].as_u64().ok_or_else(broken)? as u32, time: v["time"].as_i64().ok_or_else(broken)?, tx: v["tx"].as_str().ok_or_else(broken)?.into(), fee: v["fee"].as_u64().ok_or_else(broken)?,
            transition: serde_json::from_value(v["transition"].take())? })
    }
}

/// A program's calls in one transaction.
fn calls_in(raw: &Value, program: &str, height: u32, time: i64) -> Result<Vec<Call>> {
    let text = raw.to_string();
    if !text.contains(&format!("\"program\":\"{program}\"")) { return Ok(vec![]); }
    let tx = Transaction::<N>::from_str(&text)?;
    let (id, fee) = (tx.id().to_string(), *tx.fee_amount()?);
    Ok(tx.transitions().filter(|t| t.program_id().to_string() == program).map(|t| Call { height, time, tx: id.clone(), fee, transition: t.clone() }).collect())
}

/// What takes the calls as they come: all of those up to a block, and that block's hash.
type Sink<'a> = &'a mut dyn FnMut(Vec<Call>, u32, &str) -> Result<()>;

/// A program's calls from the blocks themselves, `from` to `to`: 50 to a request (the node's range read), several at once.
/// Aleo makes a block about every 2.4 seconds, some 1.1 million a month, whatever the program. A range that comes back
/// short is an error: a missing block must never be skipped quietly.
fn from_blocks(node: &str, program: &str, from: u32, to: u32, sink: Sink) -> Result<()> {
    let fetch = |&(s, e): &(u32, u32)| -> Result<(Vec<Call>, String)> {
        let v = get(&format!("{node}/{NET}/blocks?start={s}&end={e}"))?;
        let mut blocks: Vec<(u32, i64, &Value, &str)> = v.as_array().into_iter().flatten().filter_map(|b| {
            let m = &b["header"]["metadata"];
            let h = m["height"].as_u64()? as u32;
            (h >= s && h < e && b["transactions"].is_array()).then_some((h, m["timestamp"].as_i64()?, &b["transactions"], b["block_hash"].as_str()?))
        }).collect();
        blocks.sort_by_key(|b| b.0);
        // a block without its height, time, hash or transactions was left out above, and is caught here
        if blocks.len() != (e - s) as usize { return Err(refuse("endpoint-failed", format!("the node returned {} of the {} blocks {s} to {}", blocks.len(), e - s, e - 1))); }
        let mut calls = Vec::new();
        for (h, time, txs, _) in &blocks { for t in txs.as_array().into_iter().flatten() { calls.extend(calls_in(&t["transaction"], program, *h, *time)?); } }
        Ok((calls, blocks.last().unwrap().3.to_string()))
    };
    let ranges: Vec<(u32, u32)> = (from..=to).step_by(50).map(|s| (s, (s + 50).min(to + 1))).collect();
    for some in ranges.chunks(80) {
        let got = PACE.together(some, fetch)?;
        let (through, hash) = (some.last().unwrap().1 - 1, got.last().unwrap().1.clone());
        sink(got.into_iter().flat_map(|g| g.0).collect(), through, &hash)?;
        if through < to { eprintln!("{program}: read to block {through} of {to}"); }
    }
    Ok(())
}

/// A program's calls from the list an explorer keeps of them (Provable's API, v2), `from` to `to`: many times faster where
/// the program is a small part of the chain. The list names the transactions; each is then fetched whole. False where
/// the node keeps no such list.
fn from_list(node: &str, program: &str, from: u32, to: u32, sink: Sink) -> Result<bool> {
    let url = |block: u32, id: &str| format!("{node}/{NET}/programs/{program}/latest-calls/paginated?limit=50&sort=asc&direction=next&cursor_block_number={block}&cursor_transition_id={id}");
    let (mut cursor, mut pages) = ((from, "au1".to_string()), 0);
    // the transactions listed in blocks not listed whole yet, and what was fetched since the last mark
    let mut open: BTreeMap<u32, (i64, Vec<String>)> = BTreeMap::new();
    let (mut seen, mut ready): (HashSet<String>, Vec<Call>) = (HashSet::new(), Vec::new());
    loop {
        let Some(page) = ask(&url(cursor.0, &cursor.1))? else { return if pages == 0 { Ok(false) } else { Err(refuse("endpoint-failed", "the node stopped giving the program's calls")) } };
        pages += 1;
        let calls = page["calls"].as_array().ok_or_else(|| refuse("endpoint-failed", "the node gave no list of calls"))?;
        let mut last = 0;
        for c in calls {
            let text = |k: &str| c[k].as_str().ok_or_else(|| refuse("endpoint-failed", format!("the node gave a call without its {k}")));
            last = number(&c["block_number"], "call's block")? as u32;
            if last > to { break; }
            if !text("status")?.eq_ignore_ascii_case("accepted") || !seen.insert(text("transaction_id")?.into()) { continue; }
            let time = text("block_timestamp")?.parse().map_err(|_| refuse("endpoint-failed", "the node gave a call without its time"))?;
            open.entry(last).or_insert_with(|| (time, vec![])).1.push(text("transaction_id")?.into());
        }
        let next = &page["next_cursor"];
        let on = (next["block_number"].as_i64().unwrap_or(0) as u32, next["transition_id"].as_str().unwrap_or("au1").to_string());
        // a short page is not the list's end: an empty one is, or one with nowhere to go on from
        let end = calls.is_empty() || last > to || next.is_null() || on == cursor;
        // the block the page ends in may go on in the next one: only those before it are whole
        let whole: BTreeMap<_, _> = if end { std::mem::take(&mut open) } else { let rest = open.split_off(&last); std::mem::replace(&mut open, rest) };
        let wanted: Vec<(u32, i64, String)> = whole.into_iter().flat_map(|(h, (t, ids))| ids.into_iter().map(move |id| (h, t, id))).collect();
        for c in PACE.together(&wanted, |(h, t, id)| {
            let calls = calls_in(&get(&format!("{node}/{NET}/transaction/{id}"))?, program, *h, *t)?;
            if calls.is_empty() { return Err(refuse("endpoint-failed", format!("the node lists {id} as a call of {program}, and its transaction holds none"))); }
            Ok(calls)
        })? { ready.extend(c); }
        if end { break; }
        if pages % 10 == 0 && !ready.is_empty() {
            let (h, tx) = { let c = ready.last().unwrap(); (c.height, c.tx.clone()) };
            let hash = get(&format!("{node}/{NET}/find/blockHash/{tx}"))?;
            sink(std::mem::take(&mut ready), h, hash.as_str().ok_or_else(|| refuse("endpoint-failed", format!("the node does not say which block holds {tx}")))?)?;
            seen.clear();
            for (_, ids) in open.values() { seen.extend(ids.iter().cloned()); }
            eprintln!("{program}: {} calls listed, read to block {h} of {to}", pages * 50);
        }
        cursor = on;
    }
    sink(ready, to, &block(node, to)?.1)?;
    Ok(true)
}

/// How far behind the chain's head the list is trusted: an explorer builds it some time after the blocks, and a call it has
/// not listed yet would be missed for good. What is newer is read from the blocks themselves.
const SETTLED: u32 = 10_000;

/// Every call of a program from its beginning to block `to`, in order. With a state folder, from the history kept there,
/// which is brought up to `to` first; without one, all of it from the node. `begin` gives the block to begin at, and whether
/// the program has nothing older. Returns the calls, and the block they begin at.
pub fn program_calls(node: &str, program: &str, begin: impl Fn() -> Result<(u32, bool)>, to: u32, state: Option<&Path>) -> Result<(Vec<Call>, u32)> {
    let Some(state) = state else {
        let (first, mut all) = (begin()?.0, Vec::new());
        fetch(node, program, first, to, &mut |c, _, _| { all.extend(c); Ok(()) })?;
        return Ok((all, first));
    };
    let (mut kept, first) = kept_calls(state, program, begin)?;
    let mut all = kept.items()?.into_iter().map(Call::from).collect::<Result<Vec<_>>>()?;
    if !holds(node, &kept)? { kept.reset()?; all.clear(); }
    let from = kept.through().map(|t| t.0 as u32 + 1).unwrap_or(first);
    fetch(node, program, from, to, &mut |calls, through, hash| {
        kept.append(&calls.iter().map(Call::json).collect::<Result<Vec<_>>>()?, through as u64, hash)?;
        all.extend(calls);
        Ok(())
    })?;
    all.retain(|c| c.height <= to);
    Ok((all, first))
}

/// Bring the history kept in `state` up to block `to`, without reading what is there already. Returns the block it reaches
/// and how many calls were added. Where another process is keeping it, this says how far that one is.
pub fn sync(node: &str, program: &str, begin: impl Fn() -> Result<(u32, bool)>, to: u32, state: &Path) -> Result<(u32, usize)> {
    let (mut kept, first) = kept_calls(state, program, begin)?;
    let reached = |kept: &History| kept.through().map(|t| t.0 as u32).unwrap_or(first.saturating_sub(1));
    if !kept.ours() { eprintln!("{program}: another process is keeping this history"); return Ok((reached(&kept), 0)); }
    if !holds(node, &kept)? { kept.reset()?; }
    let (from, mut added) = (kept.through().map(|t| t.0 as u32 + 1).unwrap_or(first), 0);
    fetch(node, program, from, to, &mut |calls, through, hash| { added += calls.len(); kept.append(&calls.iter().map(Call::json).collect::<Result<Vec<_>>>()?, through as u64, hash)?; Ok(()) })?;
    Ok((reached(&kept), added))
}

/// The history of a program in a state folder, and the block it begins at. The file's positions are 64-bit; Aleo's are 32.
fn kept_calls(state: &Path, program: &str, begin: impl Fn() -> Result<(u32, bool)>) -> Result<(History, u32)> {
    let (kept, first) = History::open(state, &format!("aleo:{NET}"), program, || begin().map(|(b, whole)| (b as u64, whole)))?;
    Ok((kept, first as u32))
}

/// Whether the last block kept is still the network's. Where its hash is another, the file is another network's and is begun
/// again; a node that does not have the block is behind, which says nothing about the file, and fails the read.
fn holds(node: &str, kept: &History) -> Result<bool> {
    let Some((through, hash)) = kept.through() else { return Ok(true) };
    for wait in [1, 2, 4, 0] {
        if let Some(b) = ask(&format!("{node}/{NET}/block/{through}"))? { return Ok(b["block_hash"] == *hash); }
        std::thread::sleep(std::time::Duration::from_secs(wait));
    }
    Err(refuse("endpoint-failed", format!("{} does not have block {through}, which the kept history reaches: it is behind, or another network's", host(node))))
}

fn fetch(node: &str, program: &str, from: u32, to: u32, sink: Sink) -> Result<()> {
    let mut from = from;
    // credits.aleo is called by the fee of every transaction, which the list does not count as calls
    if to >= from && to - from > 2 * SETTLED && program != "credits.aleo" {
        if from_list(node, program, from, to - SETTLED, sink)? { from = to - SETTLED + 1; }
    }
    if from <= to { from_blocks(node, program, from, to, sink) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn two_nodes_give_one_answer_or_none() {
        let at = |path: &str| format!("http://node/{NET}/{path}");
        let same = |path: &str, a: &Value, b: &Value| one_of(&at(path), Some(a.clone()), Some(b.clone())).is_some();
        assert_eq!(one_of(&at("block/height/latest"), Some(json!(9)), Some(json!(7))), Some(Some(json!(7))), "the height both have");
        let block = |change: &dyn Fn(&mut Value)| { let mut b = json!({ "block_hash": "h", "header": { "metadata": { "height": 5, "timestamp": 10 } }, "transactions": [{ "status": "accepted", "transaction": { "id": "at1" } }, { "status": "rejected", "transaction": { "id": "at2" } }] }); change(&mut b); b };
        for path in ["blocks?start=5&end=6", "block/5"] {
            let of = |b: Value| if path.starts_with("blocks") { json!([b]) } else { b };
            assert!(same(path, &of(block(&|_| {})), &of(block(&|b| b["ratifications"] = json!([1])))), "what a node tells besides");
            for (what, change) in [("a payment left out", (|b| { b["transactions"].as_array_mut().unwrap().remove(0); }) as fn(&mut Value)), ("one said to have failed", |b| b["transactions"][0]["status"] = json!("rejected")), ("another time", |b| b["header"]["metadata"]["timestamp"] = json!(11)), ("another block", |b| b["block_hash"] = json!("i"))] {
                assert!(!same(path, &of(block(&|_| {})), &of(block(&change))), "{path}: {what}");
            }
        }
        let calls = |ids: &[&str]| json!({ "calls": ids.iter().map(|id| json!({ "block_number": 5, "transaction_id": id, "status": "Accepted", "block_timestamp": "10" })).collect::<Vec<_>>(), "next_cursor": { "block_number": 5, "transition_id": "au9" } });
        let list = "programs/p.aleo/latest-calls/paginated?limit=50";
        assert!(same(list, &calls(&["at1", "at2"]), &calls(&["at1", "at2"])) && !same(list, &calls(&["at1", "at2"]), &calls(&["at1"])));
        assert_eq!(one_of(&at(list), None, Some(calls(&["at1"]))), Some(Some(calls(&["at1"]))), "a list that only one of them keeps");
        assert_eq!(one_of(&at("find/blockHash/at1"), None, None), Some(None));
        assert!(one_of(&at("find/blockHash/at1"), Some(json!("h")), None).is_none());
    }
}
