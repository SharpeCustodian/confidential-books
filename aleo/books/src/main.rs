//! THE BOOKS ON ALEO: a company's private records, read with its own viewing key, tied out.
//!
//!     aleo-books adapter                 the cbooks adapter (spec/adapter.md): one read-request/0 on standard input,
//!                                        one read-result/0 on standard output; run by the front door from this folder
//!     aleo-books new-key <file>          a new test account (written readable by this user only; the address shown)
//!
//! Needs only the company's VIEWING key (never its private key): with it, the books
//!   - find and decrypt every record the company owns (payments in, change, funding);
//!   - derive the graph key, compute each record's tag, and see which were spent (a spent record's tag appears as an
//!     input of the transition that spent it);
//!   - decrypt the company's own transitions' private inputs (who it paid, how much), with the transition view key
//!     only the caller's viewing key can recompute;
//!   - read who paid it from each incoming record's sender ciphertext.
//! Every payment OUT is read two ways and they must agree: the amount the company entered (its decrypted input), and
//! the spent record minus the change returned. A record received is read once, and the closing tie-out (the movements
//! add up to the unspent records the chain holds) is its second read.

use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use snarkvm_console::account::{Address, ViewKey};
use snarkvm_console::network::Network;
use std::io::Read;
use std::str::FromStr;

// Each network is a type in snarkVM, and its id enters the function ids the books recompute: the same three modules are
// compiled once for each, and a request is answered by the one its network names. The node's paths name it too.
#[path = "."]
pub mod mainnet {
    pub type N = snarkvm_console::network::MainnetV0;
    pub const NET: &str = "mainnet";
    #[path = "adapter.rs"] pub mod adapter;
    #[path = "chain.rs"] pub mod chain;
    #[path = "scan.rs"] pub mod scan;
}
#[path = "."]
pub mod testnet {
    pub type N = snarkvm_console::network::TestnetV0;
    pub const NET: &str = "testnet";
    #[path = "adapter.rs"] pub mod adapter;
    #[path = "chain.rs"] pub mod chain;
    #[path = "scan.rs"] pub mod scan;
}
/// The decimals taken for a token whose program does not say its own (the read then says so).
pub const D: u32 = 6;

/// A refusal with its code from spec/adapter.md.
#[derive(Debug)]
pub struct Refusal(pub &'static str, pub String);
impl std::fmt::Display for Refusal { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { write!(f, "{}", self.1) } }
impl std::error::Error for Refusal {}
pub fn refuse(code: &'static str, message: impl Into<String>) -> anyhow::Error { Refusal(code, message.into()).into() }

/// An amount in the token's own units, as a decimal string.
pub fn units(x: i128, d: u32) -> String {
    if d == 0 { return x.to_string(); }
    let s = 10i128.pow(d);
    format!("{}{}.{:0w$}", if x < 0 { "-" } else { "" }, x.abs() / s, x.abs() % s, w = d as usize)
}
/// Unix seconds as `YYYY-MM-DDTHH:MM:SSZ` (days from the civil calendar; no time library needed).
pub fn utc(t: i64) -> String {
    let (days, secs) = (t.div_euclid(86_400), t.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60)
}
/// `YYYY-MM-DDTHH:MM:SS(.fff)Z` as unix seconds: the inverse of `utc`.
pub fn unix(t: &str) -> Option<i64> {
    let (y, m, d) = (t.get(0..4)?.parse::<i64>().ok()?, t.get(5..7)?.parse::<i64>().ok()?, t.get(8..10)?.parse::<i64>().ok()?);
    let (hh, mm, ss) = (t.get(11..13)?.parse::<i64>().ok()?, t.get(14..16)?.parse::<i64>().ok()?, t.get(17..19)?.parse::<i64>().ok()?);
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + hh * 3600 + mm * 60 + ss)
}

/// A view key from its file: the key alone, or a keys file ({"view_key": …}). A grant's material must not be able to
/// spend (spec/grant.md, rule 1): a file holding a private key is refused.
pub fn view_key_from<N: Network>(path: &str) -> Result<ViewKey<N>> {
    let text = std::fs::read_to_string(path)?;
    let t = text.trim();
    if t.starts_with('{') {
        let v: Value = serde_json::from_str(t)?;
        if v.get("private_key").is_some() { return Err(refuse("material-refused", "the material holds a private key, which can spend: give the view key alone")); }
        return ViewKey::<N>::from_str(v["view_key"].as_str().ok_or(anyhow!("no view key"))?);
    }
    if t.starts_with("APrivateKey") { return Err(refuse("material-refused", "the material is a private key, which can spend: give the view key alone")); }
    ViewKey::<N>::from_str(t)
}
/// The cbooks adapter: one request on standard input, its answer on standard output.
fn adapter() -> Result<()> {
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
/// The network a request is for, by what it names: the grant's account on a read, the asset on a sync.
fn answer(input: &str) -> Result<Value> {
    let req: Value = serde_json::from_str(input).map_err(|_| refuse("request-invalid", "the request is not JSON"))?;
    let named = req["grant"]["account"].as_str().or(req["asset"].as_str()).unwrap_or("");
    let on = |net: &str| named.strip_prefix(&format!("aleo:{net}")).is_some_and(|rest| rest.starts_with([':', '/']));
    if on(mainnet::NET) { mainnet::adapter::answer(&req) }
    else if on(testnet::NET) || named.is_empty() { testnet::adapter::answer(&req) }
    else { Err(refuse("method-unsupported", format!("this adapter reads aleo:mainnet and aleo:testnet, not {named}"))) }
}
fn main() -> Result<()> {
    let a: Vec<String> = std::env::args().collect();
    match a.get(1).map(String::as_str) {
        Some("adapter") => adapter(),
        Some("new-key") if a.len() == 3 => {
            // A new random account, written to a file readable by this user only; only the address is shown.
            use std::os::unix::fs::PermissionsExt;
            let pk = snarkvm_console::account::PrivateKey::<testnet::N>::new(&mut rand::rng())?;
            let vk = ViewKey::try_from(&pk)?;
            let addr = Address::try_from(&vk)?;
            std::fs::write(&a[2], json!({"private_key": pk.to_string(), "view_key": vk.to_string(), "address": addr.to_string()}).to_string())?;
            std::fs::set_permissions(&a[2], std::fs::Permissions::from_mode(0o600))?;
            println!("{}", addr);
            Ok(())
        }
        _ => Err(anyhow!("usage: aleo-books adapter | aleo-books new-key <file>")),
    }
}

