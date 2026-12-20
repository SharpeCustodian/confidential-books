//! The adapter (spec/adapter.md): one read-request/0 on standard input, one read-result/0 on standard output.
//!
//! Three methods. `solana-ct-owner-keys` reads one token account with its owner's decryption keys; `solana-ct-auditor-key`
//! reads every account on a mint (or the grant's one) with the mint's auditor key, while it was the auditor. The books are
//! of the CONFIDENTIAL balance (pending and available together): a deposit is money into it from the account's public
//! balance, a withdrawal money out to it. The public balance's own movements are left out, and counted in the notes:
//! anyone can read them. `solana-wallet` reads a wallet's SOL, the network's fees among it, which is public and takes no key (wallet.rs).
//! `sync` keeps a mint's public history for the auditor's reads, with no key; `receive` says how a
//! payment is to name its invoice; `confirm` reads again by the proof a read left, with no key.

use crate::auditor;
use crate::chain::*;
use crate::keys::{self, Material};
use crate::owner::{self, Kind, Row};
use crate::proof::{self, Shows};
use crate::steps::{self, joined, Step};
use crate::wallet;
use serde_json::{json, Value};
use solana_zk_sdk::encryption::elgamal::{ElGamalCiphertext as Ct, ElGamalKeypair};
use std::io::Read as _;

/// Answer one request; returns the exit code.
pub fn run() -> i32 {
    let name = std::fs::read_to_string("adapter.json").ok().and_then(|m| serde_json::from_str::<Value>(&m).ok())
        .map(|m| json!({ "name": m["name"], "release": m["release"] })).unwrap_or(json!({ "name": "solana", "release": "?" }));
    let mut input = String::new();
    let answer = std::io::stdin().read_to_string(&mut input).map_err(|_| refusal("request-invalid", "the request cannot be read")).and_then(|_| answer(&input));
    match answer {
        Ok(mut result) => {
            result["version"] = json!("read-result/0");
            result["adapter"] = name;
            println!("{result}");
            0
        }
        Err(e) => {
            eprintln!("{e}");
            println!("{}", json!({ "version": "read-result/0", "adapter": name, "error": { "code": e.code, "message": e.message } }));
            1
        }
    }
}

/// What every read shares: where it reads, the grant, and the span asked for.
struct Ask<'a> { url: &'a str, network: String, source: String, state: Option<&'a std::path::Path>, grant: &'a Value, from: i64, until: i64, first: Option<u64>, last: Option<u64> }

impl Ask<'_> {
    /// A movement of the books, as movement/2.
    fn movement(&self, account: &str, asset: &str, r: &Row, d: u32, one_read: &str) -> Value {
        let (movement, visibility) = r.kind.spec().unwrap_or(("", ""));
        let mut m = json!({
            "version": "movement/2", "network": self.network, "rail": "solana", "family": self.grant["family"],
            "account": format!("{}:{account}", self.network), "asset": asset, "time_utc": iso(r.time), "block": r.slot.to_string(),
            "transaction": r.sig, "movement": movement, "visibility": visibility, "party": r.party, "amount": units(r.amount, d),
            "balance_after": r.confidential.map(|b| units(b, d)).unwrap_or_default(), "matched": "-", "grant": self.grant["id"],
            "reads": r.reads.iter().filter_map(|x| x.value.as_ref().ok().map(|v| { let mut r = json!({ "what": x.what, "how": x.how, "amount": units(*v, d), "source": self.source }); if x.of_total() { r["of"] = json!("total"); } r })).collect::<Vec<_>>(),
            "checks": r.checks(d, one_read),
        });
        if let Some(reference) = &r.reference { m["reference"] = json!(reference); }
        m
    }
    fn within(&self, r: &Row, from: i64, until: i64) -> bool { !self.before(r.time, r.slot, from) && !self.after(r.time, r.slot, until) }
    fn before(&self, time: i64, slot: u64, from: i64) -> bool { time < from || self.first.is_some_and(|f| slot < f) }
    fn after(&self, time: i64, slot: u64, until: i64) -> bool { time >= until || self.last.is_some_and(|l| slot > l) }
    /// The account's steps in the span: the first, and the one after the last.
    fn span(&self, steps: &[Step], from: i64, until: i64) -> (usize, usize) {
        let i0 = steps.iter().position(|s| !self.before(s.time, s.slot, from)).unwrap_or(steps.len());
        (i0, steps.iter().position(|s| self.after(s.time, s.slot, until)).unwrap_or(steps.len()).max(i0))
    }
    /// The balance before the span and at its end, from rows in history order: each row carries the balance after it.
    fn ends(&self, rows: &[&Row], from: i64, until: i64) -> (Option<i128>, Option<i128>) {
        let i0 = rows.iter().position(|r| !self.before(r.time, r.slot, from)).unwrap_or(rows.len());
        let i1 = rows.iter().position(|r| self.after(r.time, r.slot, until)).unwrap_or(rows.len()).max(i0);
        let after = |i: usize| if i == 0 { Some(0) } else { rows[i - 1].confidential };
        (after(i0), after(i1))
    }
    /// What was covered: from `from` until `until`; the last slot read, where the read reached the chain's tip.
    fn covered(&self, from: i64, until: i64, tip: Option<u64>, stopped: Option<String>) -> Value {
        let mut c = json!({ "from": iso(from), "until": iso(until) });
        if let Some(f) = self.first { c["first"] = json!(f.to_string()); }
        if let Some(l) = self.last.into_iter().chain(tip).min() { c["last"] = json!(l.to_string()); }
        if let Some(s) = stopped { c["stopped"] = json!(s); }
        c
    }
}

fn answer(input: &str) -> Res<Value> {
    let invalid = |m: &str| refusal("request-invalid", m.to_string());
    let req: Value = serde_json::from_str(input).map_err(|_| invalid("the request is not JSON"))?;
    let state = req["state"].as_str().map(std::path::Path::new);
    if let (Some(a), Some(b)) = (req["endpoints"][0].as_str(), req["endpoints"][1].as_str()) { if a != b { confirmed_by(b); } }
    if req["version"] == "sync-request/0" { return keep(&req, state); }
    if req["version"] == "receive-request/0" { return pay_to(&req); }
    if req["version"] == "confirm-request/0" { return confirm(&req); }
    if req["version"] != "read-request/0" { return Err(invalid("the request is not a read-request/0, a receive-request/0, a confirm-request/0 or a sync-request/0")); }
    if req["action"] != "read" { return Err(invalid("this adapter answers read and sync only")); }
    let url = req["endpoints"][0].as_str().ok_or_else(|| invalid("no endpoint"))?;
    let time = |k: &str| req["period"][k].as_str().and_then(unix).ok_or_else(|| invalid(&format!("period.{k} is not a time")));
    let slot = |k: &str| req["positions"][k].as_str().map(|p| p.parse::<u64>().map_err(|_| invalid(&format!("positions.{k} is not a slot")))).transpose();
    let ask = Ask { url, network: network(url)?, source: host(url), state, grant: &req["grant"], from: time("from")?, until: time("until")?, first: slot("first")?, last: slot("last")? };
    let method = req["grant"]["method"].as_str().unwrap_or("no method");
    if method == "solana-wallet" { return wallet_read(&ask); }
    if !matches!(method, "solana-ct-owner-keys" | "solana-ct-auditor-key") {
        return Err(refusal("method-unsupported", format!("this adapter reads solana-ct-owner-keys, solana-ct-auditor-key and solana-wallet, not {method}")));
    }
    match (method, keys::read(req["material"].as_str().unwrap_or(""))?) {
        ("solana-ct-owner-keys", Material::Owner(k)) => owner_read(&ask, &k, &req["prove"]),
        ("solana-ct-auditor-key", Material::Auditor(k)) => {
            let amount = |lo: &Ct, hi: &Ct| keys::parts(&k, lo, hi).ok_or_else(|| "the auditor's amount does not decrypt".to_string());
            auditor_read(&ask, &auditor::Opens { key: keys::pubkey(&k), amount: &amount }, (!req["prove"].is_null()).then_some(&k))
        }
        ("solana-ct-owner-keys", _) => Err(refusal("material-refused", "an owner-keys grant takes the owner's two keys (ElGamal and AES), not an auditor's")),
        _ => Err(refusal("material-refused", "an auditor-key grant takes the mint's auditor key alone, not an owner's keys")),
    }
}

/// `receive`: how a payment of one invoice says which it is. Unlike the amount, a memo is there for anyone to read.
fn pay_to(req: &Value) -> Res<Value> {
    let account = req["grant"]["account"].as_str().and_then(|a| a.rsplit(':').next()).filter(|a| is_address(a)).ok_or_else(|| refusal("request-invalid", "the grant does not name a Solana account"))?;
    Ok(json!({ "receive": { "to": account, "carry": { "in": "note", "value": req["reference"],
        "how": "The note is a memo in the same transaction, right before the transfer. Anyone can read a memo, though not the amount: it should say the number and nothing more." } } }))
}

/// `sync`: a mint's confidential history, kept in the state folder for whichever auditor reads next. No key is given, and the
/// amounts in it stay encrypted.
fn keep(req: &Value, state: Option<&std::path::Path>) -> Res<Value> {
    let invalid = |m: String| refusal("request-invalid", m);
    if req["method"] != "solana-ct-auditor-key" { return Err(invalid("an account's own history is not kept: it would show whose it is. A mint's is (solana-ct-auditor-key)".into())); }
    let url = req["endpoints"][0].as_str().ok_or_else(|| invalid("no endpoint".into()))?;
    let network = network(url)?;
    let mint = req["asset"].as_str().and_then(|a| a.strip_prefix(&format!("{network}/token:"))).filter(|m| is_address(m))
        .ok_or_else(|| invalid(format!("name the mint whose history to keep as the asset, on the network the endpoint serves: {network}/token:<mint>")))?;
    let (through, added) = crate::mint::sync(url, &network, mint, state.ok_or_else(|| invalid("sync keeps the history in a state folder: give one".into()))?)?;
    Ok(json!({ "sync": { "source": mint, "through": through.to_string(), "time": iso(block_time(url, through)?), "added": added } }))
}

/// The bare address in a CAIP-10 account on this network.
fn address<'a>(ask: &Ask, id: &'a str) -> Res<&'a str> {
    let a = id.strip_prefix(&format!("{}:", ask.network))
        .ok_or_else(|| refusal("method-unsupported", format!("{id} is not on {}, the network the endpoint serves", ask.network)))?;
    if is_address(a) { Ok(a) } else { Err(refusal("request-invalid", format!("{a} is not a Solana address"))) }
}

/// A wallet's SOL in the period: the fees it paid, and what else came and went.
fn wallet_read(ask: &Ask) -> Res<Value> {
    let invalid = |m: String| refusal("request-invalid", m);
    let account_id = ask.grant["account"].as_str().ok_or_else(|| invalid("the grant names the wallet as its account".into()))?;
    let (account, asset) = (address(ask, account_id)?, format!("{}/slip44:501", ask.network));
    if ask.grant["assets"].as_array().is_some_and(|all| !all.iter().any(|a| a.as_str() == Some(asset.as_str()))) { return Err(invalid(format!("a wallet's SOL is {asset}, which the grant does not name"))); }
    let w = wallet::read(ask.url, account, ask.from)?;
    let tip = block_time(ask.url, w.slot)?;
    let until = ask.until.min(tip + 1);
    let (i0, i1) = (w.changes.iter().position(|c| !ask.before(c.time, c.slot, ask.from)).unwrap_or(w.changes.len()), w.changes.iter().position(|c| ask.after(c.time, c.slot, until)).unwrap_or(w.changes.len()));
    let held_at = |i: usize| w.changes.get(i).map_or(w.held, |c| c.before);
    let in_all = || json!({ "what": "closing balance", "how": format!("each change since begins where the last one ended, up to the {} SOL the wallet holds", units(w.held, SOL)), "of": "total" });
    let mut movements = Vec::new();
    for c in &w.changes[i0..i1.max(i0)] {
        let mut row = |movement: &str, party: &str, amount: i128, after: i128, first: (&str, String), second: Option<(&str, String)>| {
            let own = second.is_some();
            let mut reads = vec![json!({ "what": first.0, "how": first.1 }), second.map_or_else(in_all, |(what, how)| json!({ "what": what, "how": how }))];
            for r in reads.iter_mut() { r["amount"] = json!(units(amount, SOL)); r["source"] = json!(ask.source); }
            movements.push(json!({ "version": "movement/2", "network": ask.network, "rail": "solana", "family": ask.grant["family"], "account": account_id, "asset": asset, "time_utc": iso(c.time), "block": c.slot.to_string(),
                "transaction": c.sig, "movement": movement, "visibility": "public", "party": party, "amount": units(amount, SOL), "balance_after": units(after, SOL), "matched": "-", "grant": ask.grant["id"], "reads": reads,
                "checks": match &w.broken { Some(why) => format!("COULD NOT CONFIRM: {why}"), None => if own { "two reads agree (one source)" } else { "one read, and the total agrees" }.to_string() } }));
        };
        let (moved, step) = (c.moved(), "the wallet's SOL before and after the transaction");
        if c.fee != 0 { row("fee", "Solana", -c.fee, c.before - c.fee, ("network fee", "the transaction's own, which its first signer pays".into()), (moved == 0).then(|| ("balance step", step.into()))); }
        if moved != 0 {
            row(if moved > 0 { "received" } else { "paid" }, c.party.as_deref().unwrap_or("several accounts"), moved, c.after, ("balance step", if c.fee != 0 { format!("{step}, less the fee") } else { step.into() }),
                c.party.as_ref().map(|p| ("the other side", format!("what {p} gained or lost in the same transaction"))));
        }
    }
    Ok(json!({ "movements": movements, "balances": [{ "account": account_id, "asset": asset, "opening": units(held_at(i0), SOL), "closing": units(held_at(i1.max(i0)), SOL) }], "notes": [],
        "covered": ask.covered(ask.from, until, (tip + 1 <= ask.until).then_some(w.slot), None) }))
}

/// `prove`: what a proof is to show of it, where one was asked for.
fn owner_read(ask: &Ask, keys: &keys::OwnerKeys, prove: &Value) -> Res<Value> {
    let account_id = ask.grant["account"].as_str().ok_or_else(|| refusal("request-invalid", "an owner-keys grant names its account"))?;
    let account = address(ask, account_id)?;
    let mut s = owner::scan(ask.url, keys, account)?;
    if !s.chain.confidential { return Err(refusal("request-invalid", format!("{account} has no confidential balance (no confidential transfer extension)"))); }
    let asset = format!("{}/token:{}", ask.network, s.chain.mint);
    if let Some(assets) = ask.grant["assets"].as_array() {
        if !assets.iter().any(|a| a.as_str() == Some(asset.as_str())) { return Err(refusal("request-invalid", format!("{account} holds {asset}, which the grant does not name"))); }
    }
    let tip = block_time(ask.url, s.history.slot)?;
    let until = ask.until.min(tip + 1);
    let d = s.decimals;
    let books = |r: &Row| r.kind.spec().is_some_and(|(_, v)| v == "private");
    // the replay against the account's own state at the same slot
    if s.chain.available != s.available || s.chain.pending != Some(s.pending) {
        let shown = |a: Option<i128>| a.map(|a| units(a, d)).unwrap_or("(does not decrypt)".into());
        let why = format!("the account's balance on the chain (available {}, pending {}) is not what its movements add up to (available {}, pending {})",
            shown(s.chain.available.map(|a| a as i128)), shown(s.chain.pending), shown(s.available.map(|a| a as i128)), units(s.pending, d));
        for r in s.rows.iter_mut().filter(|r| books(r)) { r.unconfirmed.get_or_insert(why.clone()); }
    }
    let (opening, closing) = ask.ends(&s.rows.iter().collect::<Vec<_>>(), ask.from, until);
    let movements: Vec<Value> = s.rows.iter().filter(|r| books(r) && ask.within(r, ask.from, until))
        .map(|r| ask.movement(account, &asset, r, d, "the chain gives this amount once")).collect();
    let public = s.rows.iter().filter(|r| r.kind.spec().is_some_and(|(_, v)| v == "public") && ask.within(r, ask.from, until)).count();
    let mut notes: Vec<String> = Vec::new();
    if public > 0 {
        let (n, are) = if public == 1 { ("1 movement".to_string(), "it is") } else { (format!("{public} movements"), "they are") };
        notes.push(format!("{n} of the account's public balance in the period: not in these books ({are} public: anyone can read them)"));
    }
    let balances = match (opening, closing) {
        (Some(o), Some(c)) => json!([{ "account": account_id, "asset": asset, "opening": units(o, d), "closing": units(c, d) }]),
        _ => { notes.push("the confidential balance could not be decrypted throughout: no opening and closing balances".into()); json!([]) }
    };
    let proof = if prove.is_null() { None } else {
        let made = shows(prove, d).map_err(|e| e.message).and_then(|shows| proof::make(&s.history, keys, ask.span(&s.history.steps, ask.from, until), shows));
        made.map_err(|why| notes.push(format!("no proof of this was made: {why}"))).ok()
    };
    let mut answer = json!({ "movements": movements, "balances": balances, "notes": notes,
        "covered": ask.covered(ask.from, until, (tip + 1 <= ask.until).then_some(s.history.slot), None) });
    if let Some(p) = proof { answer["proof"] = p; }
    Ok(answer)
}

/// What a proof shows, as it was asked for.
fn shows(asked: &Value, decimals: u32) -> Res<Shows> {
    Shows::of(asked, decimals).ok_or_else(|| refusal("request-invalid", format!("{asked} is not something a proof shows of a token with {decimals} decimals")))
}

/// `confirm`: a read again, by the proof it left and with no key (proof.rs).
fn confirm(req: &Value) -> Res<Value> {
    let invalid = |m: &str| refusal("request-invalid", m.to_string());
    let url = req["endpoints"][0].as_str().ok_or_else(|| invalid("no endpoint"))?;
    let time = |k: &str| req["period"][k].as_str().and_then(unix).ok_or_else(|| invalid(&format!("period.{k} is not a time")));
    // what the records say of the grant is all that is known of it here
    let grant = json!({ "id": req["grant"], "family": "decrypt", "account": req["account"], "assets": req["assets"] });
    let ask = Ask { url, network: network(url)?, source: host(url), state: req["state"].as_str().map(std::path::Path::new), grant: &grant, from: time("from")?, until: time("until")?, first: None, last: None };
    if req["method"] == "solana-ct-auditor-key" {
        let (proof, key) = (&req["proof"], proof::audited_by(&req["proof"])?);
        return auditor_read(&ask, &auditor::Opens { key, amount: &|lo, hi| proof::audited(proof, &key, &joined(lo, hi)) }, None);
    }
    let account_id = req["account"].as_str().ok_or_else(|| invalid("no account"))?;
    let account = address(&ask, account_id)?;
    let mut p = steps::account(url, account)?;
    let asset = format!("{}/token:{}", ask.network, p.mint);
    if req["assets"].as_array().is_some_and(|a| !a.iter().any(|a| a.as_str() == Some(asset.as_str()))) { return Err(invalid(&format!("{account} holds {asset}, which was not asked for"))); }
    p.fetch(url, account)?;
    let d = mint(url, &p.mint)?.1.decimals;
    let tip = block_time(url, p.slot)?;
    let until = ask.until.min(tip + 1);
    let (span, shows) = (ask.span(&p.steps, ask.from, until), shows(&req["shows"], d)?);
    let covered = ask.covered(ask.from, until, (tip + 1 <= ask.until).then_some(p.slot), None);
    let notes = json!([format!("the account's {} steps were done again on its encrypted balance, and make the one it holds", p.steps.len())]);
    if shows != Shows::Movements {
        let r = proof::less(&p, &req["proof"], span, shows)?;
        let mut line = json!({ "account": account_id, "asset": asset });
        for (k, v) in [("opening", r.opening), ("closing", r.closing)] { if let Some(v) = v { line[k] = json!(units(v, d)); } }
        if shows == Shows::Totals {
            line["totals"] = r.totals.iter().map(|t| { let mut x = json!({ "movement": t.movement, "count": t.count }); if let Some(a) = t.amount { x["amount"] = json!(units(a, d)); } x }).collect();
        }
        for (k, is) in [("at_least", r.at_least), ("never_below", r.never_below)] { if is { line[k] = req["shows"][k].clone(); } }
        return Ok(json!({ "summary": [line], "notes": notes, "covered": covered }));
    }
    let r = proof::read(&p, &req["proof"], span)?;
    let balances = match (r.opening, r.closing) { (Some(o), Some(c)) => json!([{ "account": account_id, "asset": asset, "opening": units(o, d), "closing": units(c, d) }]), _ => json!([]) };
    Ok(json!({ "movements": r.rows.iter().map(|m| ask.movement(account, &asset, m, d, "its proof does not show the balances too")).collect::<Vec<_>>(), "balances": balances,
        "notes": notes, "covered": covered }))
}

/// `prove`: the key, where the read is to leave a proof.
fn auditor_read(ask: &Ask, opens: &auditor::Opens, prove: Option<&ElGamalKeypair>) -> Res<Value> {
    let asset = ask.grant["assets"][0].as_str().ok_or_else(|| refusal("request-invalid", format!("name the mint in the grant's assets, as {}/token:<mint>", ask.network)))?;
    let mint = asset.strip_prefix(&format!("{}/token:", ask.network))
        .ok_or_else(|| refusal("request-invalid", format!("{asset} is not a token on {}, the network the endpoint serves", ask.network)))?;
    if !is_address(mint) { return Err(refusal("request-invalid", format!("{mint} is not a Solana address"))); }
    let only = ask.grant["account"].as_str().map(|a| address(ask, a)).transpose()?;
    let s = auditor::scan(ask.url, &ask.network, opens, mint, ask.state)?;
    let d = s.decimals;
    if s.windows.is_empty() { return Err(refusal("material-refused", "this key has never been the mint's auditor")); }
    // the time this key was the mint's auditor that meets the period; outside it, the key reads nothing (it was revoked
    // going forward, or not yet named)
    let Some(w) = s.windows.iter().find(|w| w.0 < ask.until && w.1.map_or(true, |e| e > ask.from)).copied() else {
        let when = s.windows.iter().map(|w| format!("{} to {}", iso(w.0), w.1.map(iso).unwrap_or("now".into()))).collect::<Vec<_>>().join(", ");
        return Ok(json!({ "movements": [], "balances": [], "notes": [],
            "covered": ask.covered(ask.from, ask.from, None, Some(format!("this key was not the mint's auditor during the period (it was from {when})"))) }));
    };
    let mine = |a: &str| only.map_or(true, |o| o == a);
    // the read begins after the last transfer in the period this key could not read, before it became the auditor
    let from = begins(s.rows.iter().filter(|(a, r)| r.kind == Kind::Unread && mine(a)).map(|(_, r)| r.time), ask.from, w.0);
    let tip = block_time(ask.url, s.slot)?;
    let (until, stopped) = match w.1 {
        Some(end) if end < ask.until && end <= tip => (end, Some(format!("the mint's auditor key was changed at {}: what came after is encrypted to the next key", iso(end)))),
        _ => (ask.until.min(tip + 1), None),
    };
    let shown: Vec<&(String, Row)> = s.rows.iter().filter(|(a, r)| r.kind.spec().is_some() && mine(a) && ask.within(r, from, until)).collect();
    let movements: Vec<Value> = shown.iter().map(|(a, r)| ask.movement(a, asset, r, d, auditor::ONE_READ)).collect();
    // each account's balance before the span and at its end, where every transfer of it so far was this key's to read
    let mut accounts: Vec<&String> = s.rows.iter().filter(|(a, r)| mine(a) && r.time < until).map(|(a, _)| a).collect();
    accounts.sort();
    accounts.dedup();
    let (mut balances, mut notes) = (Vec::new(), Vec::new());
    for a in accounts {
        let own: Vec<&Row> = s.rows.iter().filter(|(x, _)| x == a).map(|(_, r)| r).collect();
        match ask.ends(&own, from, until) {
            (Some(0), Some(0)) if !own.iter().any(|r| r.kind.spec().is_some() && ask.within(r, from, until)) => {}
            (Some(o), Some(c)) => balances.push(json!({ "account": format!("{}:{a}", ask.network), "asset": asset, "opening": units(o, d), "closing": units(c, d) })),
            _ if own.iter().any(|r| r.kind == Kind::Unread && r.time < until) => notes.push(format!("{a} moved confidentially while this key was not the mint's auditor: its balance is not known to this key")),
            _ => notes.push(format!("no balance is stated for {a}: it is the sum of all its payments, and some of them could not be read")),
        }
    }
    if s.fee { notes.push("the mint charges a transfer fee: what a recipient received is the amount less the fee, which the auditor key does not read".into()); }
    let proof = prove.map(|key| proof::make_audited(key, &shown.iter().map(|(_, r)| r).collect::<Vec<_>>())).and_then(|made| made.map_err(|why| notes.push(format!("no proof of this was made: {why}"))).ok());
    let mut answer = json!({ "movements": movements, "balances": balances, "notes": notes,
        "covered": ask.covered(from, until, (stopped.is_none() && tip + 1 <= ask.until).then_some(s.slot), stopped) });
    if let Some(p) = proof { answer["proof"] = p; }
    Ok(answer)
}

/// Where an auditor's read begins, whose key was named at `named`: after the last transfer before that which it cannot read. Several slots
/// share a second, and what a period covers is told in seconds: one in the very second of the change counts as before it.
fn begins(unread: impl Iterator<Item = i64>, from: i64, named: i64) -> i64 { unread.filter(|t| (from..=named).contains(t)).max().map_or(from, |t| t + 1) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_auditors_read_begins_after_the_last_transfer_it_cannot_read() {
        let at = |unread: &[i64]| begins(unread.iter().copied(), 100, 200);
        assert_eq!([at(&[]), at(&[50]), at(&[120, 150, 130]), at(&[199])], [100, 100, 151, 200]);
        assert_eq!(at(&[200]), 201, "in the same second, a slot before the change");
        assert_eq!(at(&[300]), 100, "after it was changed again: where the read ends, not where it begins");
    }
}
