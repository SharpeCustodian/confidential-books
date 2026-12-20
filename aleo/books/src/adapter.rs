//! The adapter (spec/adapter.md): one request on standard input, one read-result/0 on standard output. `read` reads an
//! account with its view key; `sync` brings a program's public history in the state folder up to date, with no key.

use crate::chain::{block, confirmed_by, deployed_at, host, latest_height, listed, program_calls, registered_decimals, source, sync, REGISTRY};
use crate::scan::{movement, scan, Records};
use crate::{refuse, units, unix, utc, view_key_from, Refusal, D, N, NET};
use anyhow::Result;
use serde_json::{json, Value};
use snarkvm_console::account::Address;
use snarkvm_console::program::ProgramID;
use snarkvm_console::types::Field;
use std::io::Read;
use std::path::PathBuf;
use std::str::FromStr;

pub fn run() -> Result<()> {
    let manifest: Value = serde_json::from_str(&std::fs::read_to_string("adapter.json")?)?;
    let id = json!({ "name": manifest["name"], "release": manifest["release"] });
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    match answer(&input) {
        Ok(mut result) => {
            result["version"] = json!("read-result/0");
            result["adapter"] = id;
            println!("{}", result);
            Ok(())
        }
        Err(e) => {
            let code = e.downcast_ref::<Refusal>().map(|r| r.0).unwrap_or("internal");
            eprintln!("{e}");
            println!("{}", json!({ "version": "read-result/0", "error": { "code": code, "message": e.to_string() } }));
            std::process::exit(1);
        }
    }
}

fn answer(input: &str) -> Result<Value> {
    let req: Value = serde_json::from_str(input).map_err(|_| refuse("request-invalid", "the request is not JSON"))?;
    match (req["version"].as_str(), req["action"].as_str()) {
        (Some("read-request/0"), Some("read")) => read(&req),
        (Some("sync-request/0"), _) => keep(&req),
        (Some("read-request/0"), _) => Err(refuse("request-invalid", "this adapter answers read and sync only")),
        _ => Err(refuse("request-invalid", "the request is not a read-request/0, nor a sync-request/0")),
    }
}

/// The program an asset is held in, and the token within it where it holds many.
fn program_of(asset: Option<&str>) -> Result<(String, Option<String>)> {
    let network = format!("aleo:{NET}");
    let asset = asset.ok_or_else(|| refuse("request-invalid", format!("name the program in the assets, as {network}/program:<program id>[/<token id>]")))?;
    let rest = asset.strip_prefix(&format!("{network}/program:")).ok_or_else(|| refuse("request-invalid", format!("{asset} is not a program on {network}")))?;
    // a CAIP-19 reference allows no underscore: program ids write `_` as %5F (spec/README.md, provisional names)
    let decoded = rest.replace("%5F", "_").replace("%5f", "_");
    let (program, token) = match decoded.split_once('/') { Some((p, t)) => (p.to_string(), Some(t.to_string())), None => (decoded, None) };
    ProgramID::<N>::from_str(&program).map_err(|_| refuse("request-invalid", format!("{program} is not a program id")))?;
    Ok((program, token))
}
/// The endpoint, confirmed by the other where the request gives two.
fn node_of(req: &Value) -> Result<&str> {
    let at = |i: usize| req["endpoints"][i].as_str().map(|n| n.trim_end_matches('/'));
    let first = at(0).ok_or_else(|| refuse("request-invalid", "no endpoint"))?;
    if let Some(other) = at(1).filter(|o| *o != first) { confirmed_by(first, other); }
    Ok(first)
}
fn setting(req: &Value, name: &str) -> Option<u32> { req["settings"][name].as_u64().map(|n| n as u32) }

/// `sync`: every call of the program, kept in the state folder for whichever account is read next. No key is given, and
/// nothing in what is kept is anyone's in particular.
fn keep(req: &Value) -> Result<Value> {
    let (program, _) = program_of(req["asset"].as_str())?;
    let (node, state) = (node_of(req)?, req["state"].as_str().ok_or_else(|| refuse("request-invalid", "sync keeps the history in a state folder: give one"))?);
    let latest = latest_height(node)?;
    let (through, added) = sync(node, &program, || Ok((deployed_at(node, &program)?, true)), latest, &PathBuf::from(state))?;
    Ok(json!({ "sync": { "source": program, "through": through.to_string(), "time": utc(block(node, through)?.0), "added": added } }))
}

fn read(req: &Value) -> Result<Value> {
    let g = &req["grant"];
    let network = format!("aleo:{NET}");
    let account_id = g["account"].as_str().ok_or_else(|| refuse("request-invalid", "the grant names no account"))?;
    let account = account_id.strip_prefix(&format!("{network}:")).ok_or_else(|| refuse("method-unsupported", format!("this adapter reads {network}")))?;
    let asset = g["assets"][0].as_str();
    let (program, token_id) = program_of(asset)?;
    let asset = asset.unwrap_or_default();
    let token = token_id.as_deref().map(|t| Field::<N>::from_str(t).map_err(|_| refuse("request-invalid", format!("{t} is not a token id")))).transpose()?;
    let vk = view_key_from(req["material"].as_str().unwrap_or("")).map_err(|e| if e.downcast_ref::<Refusal>().is_some() { e }
        else { refuse("material-refused", "the material is not an Aleo view key, nor a keys file holding one") })?;
    if Address::<N>::try_from(&vk)?.to_string() != account { return Err(refuse("material-refused", "this view key is not the grant's account's")); }
    let node = node_of(req)?;

    // the period as block heights: the first block at or after each time, by the blocks' own timestamps
    let seconds = |k: &str, v: &Value| unix(v.as_str().unwrap_or("")).ok_or_else(|| refuse("request-invalid", format!("{k} is not a time")));
    let (from, until) = (seconds("period.from", &req["period"]["from"])?, seconds("period.until", &req["period"]["until"])?);
    let latest = latest_height(node)?;
    let time_at = |h: u32| -> Result<i64> { Ok(block(node, h)?.0) };
    let first_at_or_after = |t: i64| -> Result<u32> {
        let (mut lo, mut hi) = (0u32, latest + 1);
        while lo < hi { let mid = lo + (hi - lo) / 2; if time_at(mid)? >= t { hi = mid } else { lo = mid + 1 } }
        Ok(lo)
    };
    let mut first = first_at_or_after(from)?;
    let mut last = first_at_or_after(until)?.saturating_sub(1).min(latest);
    if let Some(p) = req["positions"]["first"].as_str().and_then(|x| x.parse::<u32>().ok()) { first = first.max(p); }
    if let Some(p) = req["positions"]["last"].as_str().and_then(|x| x.parse::<u32>().ok()) { last = last.min(p); }
    let latest_time = time_at(latest)?;
    let covered_until = if latest_time >= until { req["period"]["until"].as_str().unwrap_or("").to_string() } else { utc(latest_time.max(from) + 1) };
    let read_from = host(node);
    if first > last {
        return Ok(with_fees(req, vec![], json!({ "movements": [], "balances": [], "covered": { "from": req["period"]["from"], "until": covered_until } })));
    }
    // the token's decimals: the registry's own, or the setting, or six, and said
    let mut notes: Vec<String> = Vec::new();
    let d = match (program == REGISTRY, &token_id, setting(req, "decimals")) {
        (true, Some(t), _) => registered_decimals(node, t)?,
        (true, None, _) => return Err(refuse("request-invalid", format!("{REGISTRY} holds many tokens: name one in the asset, as …/program:<program id>/<token id>"))),
        (_, _, Some(d)) if d <= 38 => d,
        _ => { notes.push(format!("{program} does not say its token's decimals: amounts are stated with {D} (the setting \"decimals\" changes it)")); D }
    };
    let records = Records::of(&source(node, &program)?, req["settings"]["record"].as_str()).map_err(|why| refuse("request-invalid", format!("{program}: {why}")))?;
    // A record made before the period can be spent in it, so the account's records are rebuilt from the program's first
    // deployment, before which it had none. `history_from` starts later, for whoever knows the account held nothing then.
    let begin = || match setting(req, "history_from") { Some(h) => Ok((h.min(first), false)), None => Ok((deployed_at(node, &program)?, true)) };
    let (calls, start) = program_calls(node, &program, begin, last, req["state"].as_str().map(PathBuf::from).as_deref())?;
    if setting(req, "history_from").is_some_and(|h| h.min(first) == start) { notes.push(format!("the account's records are read from block {start}, as asked: one made before it and never spent would not be seen")); }
    notes.extend(listed(&program));
    let s = scan(&calls, &vk, &records, token, start, d)?;
    let grant = g["id"].as_str().unwrap_or("-");
    let opening = s.rows.iter().filter(|r| r.height < first).last().map(|r| r.balance).unwrap_or(0);
    let movements: Vec<Value> = s.rows.iter().filter(|r| r.height >= first).map(|r| movement(r, &s, d, &network, account, asset, grant, &read_from)).collect();
    if !s.whole { notes.push(format!("the account spent records made before block {start}, where this read begins: no balance is stated")); }
    let problems: Vec<String> = if s.whole && s.running != s.unspent { vec![format!("COULD NOT CONFIRM: the movements add up to {}, the unspent records to {}", units(s.running, d), units(s.unspent, d))] } else { vec![] };
    let fees = s.fees.iter().filter(|(time, ..)| unix(time).is_some_and(|t| t >= from)).map(|(time, tx, fee)| json!({ "time_utc": time, "transaction": tx, "asset": format!("{network}/slip44:683"), "amount": units(*fee as i128, 6) })).collect();
    Ok(with_fees(req, fees, json!({
        "movements": movements,
        "balances": if s.whole { json!([{ "account": account_id, "asset": asset, "opening": units(opening, d), "closing": units(s.running, d) }]) } else { json!([]) },
        "covered": { "from": req["period"]["from"], "until": covered_until, "first": first.to_string(), "last": last.to_string() },
        "notes": notes, "problems": problems,
    })))
}
/// The answer with the network fees in it, where they were asked for: in Aleo's own credits, of the transactions the account made.
fn with_fees(req: &Value, fees: Vec<Value>, mut answer: Value) -> Value { if req["fees"] == true { answer["fees"] = Value::from(fees); } answer }
