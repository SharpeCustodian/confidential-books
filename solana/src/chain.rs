//! The chain: JSON-RPC, transactions and accounts, and where Token-2022 keeps what the books read.

use base64::Engine;
use cbooks_core::pace::{asked_to_wait, Gap, Pace};
use serde_json::{json, Value};
use std::collections::HashMap;

pub const TOKEN_2022: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
pub const ZK_PROOF: &str = "ZkE1Gama1Proof11111111111111111111111111111";
/// The memo programs, newest first: versions 4, 3 and 1 (spl-memo-interface 2.1). Each is in use.
pub const MEMO: [&str; 3] = ["Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"];
// Token instructions in the open.
pub const TRANSFER: u8 = 3;
pub const MINT_TO: u8 = 7;
pub const TRANSFER_CHECKED: u8 = 12;
pub const MINT_TO_CHECKED: u8 = 14;
// The confidential transfer extension (Token-2022 instruction 27) and its own instructions.
pub const CT: u8 = 27;
pub const CT_INITIALIZE_MINT: u8 = 0;
pub const CT_UPDATE_MINT: u8 = 1;
pub const CT_EMPTY: u8 = 4;
pub const CT_DEPOSIT: u8 = 5;
pub const CT_WITHDRAW: u8 = 6;
pub const CT_TRANSFER: u8 = 7;
pub const CT_APPLY: u8 = 8;
// The FEE form of a confidential payment: every payment on a mint with a transfer fee set, even at 0 (PYUSD and USDG on
// mainnet). Its data starts like a plain transfer's (new balance, the auditor's amount, the equality and
// ciphertext-validity proof offsets), so the same reads apply. The recipient receives the amount less the fee.
pub const CT_TRANSFER_WITH_FEE: u8 = 13;
// The ZK ElGamal proof program's instruction that carries a transfer's amount for sender, recipient and auditor.
pub const VERIFY_3_HANDLES_BATCHED: u8 = 12;
// The one that carries its fee, for recipient and the mint's fee authority.
pub const VERIFY_2_HANDLES_BATCHED: u8 = 10;
/// An AES-encrypted balance (the owner's "decryptable" balance), in bytes.
pub const AE: usize = 36;
/// A confidential amount travels in two parts: the low 16 bits and the high 32.
pub const LO_BITS: u32 = 16;
// Extensions in an account's TLV data.
pub const EXT_TRANSFER_FEE_CONFIG: u16 = 1;
pub const EXT_CT_ACCOUNT: u16 = 5;
// Where the confidential account extension keeps its fields.
pub const ELGAMAL_PUBKEY: usize = 1;
pub const PENDING_LO: usize = 33;
pub const PENDING_HI: usize = 97;
pub const AVAILABLE: usize = 161;
pub const DECRYPTABLE: usize = 225;

/// Every read is of finalized state: a block that is only confirmed can still be dropped.
pub const COMMITMENT: &str = "finalized";

/// A refusal, with its code from spec/adapter.md.
#[derive(Debug)]
pub struct Refusal { pub code: &'static str, pub message: String }
impl std::fmt::Display for Refusal { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { write!(f, "{}", self.message) } }
pub type Res<T> = Result<T, Refusal>;
pub fn refusal(code: &'static str, message: impl Into<String>) -> Refusal { Refusal { code, message: message.into() } }
impl From<std::io::Error> for Refusal { fn from(e: std::io::Error) -> Self { refusal("internal", e.to_string()) } }

/// Transactions are asked for eight at once, and every question no sooner after the last than the endpoint allows.
static PACE: Pace = Pace::new(8);
static GAP: Gap = Gap::new();
/// Connections are kept open from one question to the next. An answer that has not come in a minute is not coming: some
/// endpoints drop a connection without a word.
fn agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| ureq::AgentBuilder::new().max_idle_connections_per_host(8).timeout(std::time::Duration::from_secs(60)).build())
}

/// One JSON-RPC call. Public endpoints limit how fast they answer (HTTP 429): every question then waits, for as long as the
/// endpoint asks or longer each time, about two minutes in all, then the read stops. An endpoint that cannot be reached at all
/// is asked four times.
pub fn rpc(url: &str, method: &str, params: Value) -> Res<Value> { Ok(rpc_or(url, method, params, &[])?.unwrap_or(Value::Null)) }
/// The same; None where the endpoint answers with one of the error codes in `none`.
fn rpc_or(url: &str, method: &str, params: Value, none: &[i64]) -> Res<Option<Value>> {
    together(url, method, |u| rpc_to(u, method, &params, none), |a, b| match (a, b) {
        (Some(a), Some(b)) => one_of(method, a, b).map(Some),
        (None, None) => Some(None),
        _ => None,
    })
}

/// The other endpoint, where a request gives two.
static OTHER: std::sync::OnceLock<String> = std::sync::OnceLock::new();
/// From here on every question is put to this one as well, and the two must give one answer: an endpoint that leaves a payment out, or
/// is behind, is found out by the other, and not by whoever reads the books (the same as core/endpoint.ts does on EVM chains).
pub fn confirmed_by(url: &str) { let _ = OTHER.set(url.to_string()); }
/// An endpoint by its host: the rest of its address can be a key.
pub fn host(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |x| x.1);
    rest.split(['/', '?']).next().unwrap_or(rest).rsplit('@').next().unwrap_or(rest).to_string()
}
/// What the endpoint gives, or the one answer (`one`) of both; they are asked again where they differ, as one can be a moment behind.
fn together<T: Send>(url: &str, what: &str, ask: impl Fn(&str) -> Res<T> + Sync, one: impl Fn(T, T) -> Option<T>) -> Res<T> {
    let Some(other) = OTHER.get() else { return ask(url) };
    for wait in [1, 2, 4, 0] {
        let (a, b) = std::thread::scope(|s| { let b = s.spawn(|| ask(other)); (ask(url), b.join().unwrap_or_else(|e| std::panic::resume_unwind(e))) });
        if let Some(answer) = one(a?, b?) { return Ok(answer); }
        std::thread::sleep(std::time::Duration::from_secs(wait));
    }
    Err(refusal("endpoint-failed", format!("{} and {} do not give the same answer to {what}: one of them is wrong or behind, and nothing says which. Read again, or with another", host(url), host(other))))
}
/// The one answer of two endpoints, of which one may be at a later slot than the other, and each may tell more than this reader uses;
/// None where there is none.
fn one_of(method: &str, a: Value, b: Value) -> Option<Value> {
    let each = |v: &Value, keep: &dyn Fn(&Value) -> Value| Value::from(v.as_array().into_iter().flatten().map(keep).collect::<Vec<_>>());
    let ixs = |v: &Value| each(v, &|x| json!([x["programIdIndex"], x["accounts"], x["data"]]));
    let tokens = |v: &Value| each(v, &|x| json!([x["accountIndex"], x["mint"], x["uiTokenAmount"]["amount"]]));
    let says = |v: &Value| match method {
        "getBlock" => v["blockhash"].clone(),
        "getTransaction" if !v.is_null() => {
            let (m, message) = (&v["meta"], &v["transaction"]["message"]);
            json!([v["slot"], v["blockTime"], v["transaction"]["signatures"], message["accountKeys"], ixs(&message["instructions"]), m["err"], m["fee"], m["preBalances"], m["postBalances"], tokens(&m["preTokenBalances"]), tokens(&m["postTokenBalances"]),
                each(&m["loadedAddresses"]["writable"], &Value::clone), each(&m["loadedAddresses"]["readonly"], &Value::clone), each(&m["innerInstructions"], &|x| json!([x["index"], ixs(&x["instructions"])]))])
        }
        _ => v.clone(),
    };
    // the slot that both have
    if method == "getSlot" { return Some(json!(a.as_u64()?.min(b.as_u64()?))); }
    (says(&a) == says(&b)).then_some(a)
}

fn rpc_to(url: &str, method: &str, params: &Value, none: &[i64]) -> Res<Option<Value>> {
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let failed = |e: String| refusal("endpoint-failed", format!("{}: {method}: {e}", host(url)));
    let (mut wait, mut tries) = (std::time::Duration::from_millis(500), 0);
    loop {
        let asked = GAP.turn();
        let retry = match agent().post(url).send_json(body.clone()).map(|r| r.into_json::<Value>()) {
            // some endpoints report rate limits inside the JSON (code 429 or -32429)
            Ok(Ok(res)) if matches!(res["error"]["code"].as_i64(), Some(429 | -32429)) => { GAP.refused(wait); res["error"].to_string() }
            Err(ureq::Error::Status(429, r)) => { GAP.refused(wait.max(asked_to_wait(r.header("retry-after")))); "rate limited".to_string() }
            Ok(Ok(res)) => {
                GAP.answered(asked);
                return match res.get("error") {
                    Some(e) if e["code"].as_i64().is_some_and(|c| none.contains(&c)) => Ok(None),
                    Some(e) => Err(failed(e.to_string())),
                    None => Ok(Some(res["result"].clone())),
                };
            }
            // an answer cut off on its way, or none at all
            Ok(Err(e)) => { tries += 2; std::thread::sleep(wait); format!("the answer is not whole ({e})") }
            Err(ureq::Error::Transport(t)) => { tries += 2; std::thread::sleep(wait); t.kind().to_string() }
            Err(ureq::Error::Status(code, _)) => return Err(failed(format!("HTTP {code}"))),         // its own words hold the whole address
        };
        tries += 1;
        if tries > 10 { return Err(failed(format!("still failing after several tries: {retry}"))); }
        wait = (wait * 2).min(std::time::Duration::from_secs(30));
    }
}

/// The network's CAIP-2 name: `solana:` and the first 32 characters of its genesis hash.
pub fn network(url: &str) -> Res<String> {
    let genesis = rpc(url, "getGenesisHash", json!([]))?;
    let g = genesis.as_str().ok_or_else(|| refusal("endpoint-failed", "getGenesisHash: no hash"))?;
    Ok(format!("solana:{}", &g[..g.len().min(32)]))
}

/// A base58 address of 32 bytes.
pub fn is_address(s: &str) -> bool { bs58::decode(s).into_vec().map(|b| b.len() == 32).unwrap_or(false) }

/// An account as of one finalized slot: the slot, the program that owns it, and its data (None: no such account).
pub type Account = (u64, Option<(String, Vec<u8>)>);
pub fn account(url: &str, address: &str) -> Res<Account> { account_as(url, address, <[u8]>::to_vec) }
/// The same where only some of it is used, which `says` gives. Two endpoints are each at a slot of their own, and of a busy account they hardly
/// ever show the same whole.
fn account_as(url: &str, address: &str, says: fn(&[u8]) -> Vec<u8>) -> Res<Account> {
    together(url, &format!("getAccountInfo ({address})"), |u| account_at(u, address), |a, b| one_account(a, b, says))
}
/// The one account of two endpoints, as of the earlier slot; None where what it says is another.
fn one_account(a: Account, b: Account, says: fn(&[u8]) -> Vec<u8>) -> Option<Account> {
    let what = |x: &Account| x.1.as_ref().map(|(program, data)| (program.clone(), says(data)));
    (what(&a) == what(&b)).then(|| if b.0 < a.0 { b } else { a })
}
/// Of a token account: the mint it is of, and its owner.
fn whose(raw: &[u8]) -> Vec<u8> { raw.get(..64).unwrap_or(raw).to_vec() }
/// Of a mint: its decimals, that it is one, and what it charges now and next; not its supply, nor what it has withheld.
fn terms(raw: &[u8]) -> Vec<u8> {
    [raw.get(44..45), raw.get(165..166), extension(raw, EXT_TRANSFER_FEE_CONFIG).and_then(|e| e.get(72..108))].into_iter().flatten().flatten().copied().collect()
}
fn account_at(url: &str, address: &str) -> Res<Account> {
    let r = rpc_to(url, "getAccountInfo", &json!([address, {"encoding": "base64", "commitment": COMMITMENT}]), &[])?.unwrap_or(Value::Null);
    let slot = r["context"]["slot"].as_u64().ok_or_else(|| refusal("endpoint-failed", "getAccountInfo: no slot"))?;
    if r["value"].is_null() { return Ok((slot, None)); }
    let data = base64::engine::general_purpose::STANDARD.decode(r["value"]["data"][0].as_str().unwrap_or(""))
        .map_err(|_| refusal("endpoint-failed", "getAccountInfo: data is not base64"))?;
    Ok((slot, Some((r["value"]["owner"].as_str().unwrap_or("").to_string(), data))))
}

/// A Token-2022 extension's bytes, from an account's TLV data (after the 165-byte base and the account-type byte).
pub fn extension(raw: &[u8], ty: u16) -> Option<&[u8]> {
    let mut i = 166;
    while i + 4 <= raw.len() {
        let t = u16::from_le_bytes([raw[i], raw[i + 1]]);
        let l = u16::from_le_bytes([raw[i + 2], raw[i + 3]]) as usize;
        if t == ty { return raw.get(i + 4..i + 4 + l); }
        i += 4 + l;
    }
    None
}

/// SOL's decimals: it is counted in lamports.
pub const SOL: u32 = 9;
/// What an address holds in SOL (lamports), and the slot that is of. Two endpoints are each at a slot of their own: the amount must be one.
pub fn sol_of(url: &str, address: &str) -> Res<(u64, i128)> {
    let ask = |u: &str| -> Res<(u64, i128)> {
        let v = rpc_to(u, "getBalance", &json!([address, {"commitment": COMMITMENT}]), &[])?.unwrap_or(Value::Null);
        Ok((v["context"]["slot"].as_u64().ok_or_else(|| refusal("endpoint-failed", "getBalance: no slot"))?, v["value"].as_u64().ok_or_else(|| refusal("endpoint-failed", "getBalance: no amount"))? as i128))
    };
    together(url, &format!("getBalance ({address})"), ask, |a, b| (a.1 == b.1).then(|| if b.0 < a.0 { b } else { a }))
}

/// The time a slot's block was made, in Unix seconds.
pub fn block_time(url: &str, slot: u64) -> Res<i64> {
    rpc(url, "getBlockTime", json!([slot]))?.as_i64().ok_or_else(|| refusal("endpoint-failed", format!("getBlockTime: slot {slot} has no time")))
}

/// A finalized slot's block hash. None where the slot has no block, or the endpoint no longer keeps it.
pub fn block_hash(url: &str, slot: u64) -> Res<Option<String>> {
    let gone = [-32001, -32004, -32007, -32009, -32011];
    Ok(rpc_or(url, "getBlock", json!([slot, {"transactionDetails": "none", "rewards": false, "commitment": COMMITMENT, "maxSupportedTransactionVersion": 1}]), &gone)?
        .and_then(|b| b["blockhash"].as_str().map(String::from)))
}
/// The last slot, at or before `to`, that has a block, and its hash; looked for in the hundred before it.
pub fn block_before(url: &str, to: u64) -> Res<Option<(u64, String)>> {
    let blocks = rpc(url, "getBlocks", json!([to.saturating_sub(100), to, {"commitment": COMMITMENT}]))?;
    let Some(slot) = blocks.as_array().and_then(|b| b.last()).and_then(|s| s.as_u64()) else { return Ok(None) };
    Ok(block_hash(url, slot)?.map(|h| (slot, h)))
}

/// Every successful transaction that touched an address after one slot (from the first, for None) and up to another, oldest
/// first, as (signature, slot). The endpoint answers a thousand at a time, newest first; each page asks for those before the
/// last one seen.
pub fn signatures(url: &str, address: &str, after: Option<u64>, up_to: u64) -> Res<Vec<(String, u64)>> {
    listed(url, address, up_to, false, &|slot, _| after.is_some_and(|a| slot <= a))
}
/// The same since a time, the failed ones among them: those cost their fee too.
pub fn signatures_since(url: &str, address: &str, from: i64, up_to: u64) -> Res<Vec<(String, u64)>> {
    listed(url, address, up_to, true, &|_, time| time.is_some_and(|t| t < from))
}
/// `before` says which are too old; every one listed after such a one is older still.
type Older<'a> = &'a (dyn Fn(u64, Option<i64>) -> bool + Sync);
fn listed(url: &str, address: &str, up_to: u64, failed: bool, older: Older) -> Res<Vec<(String, u64)>> {
    let sorted = |list: &[(String, u64)]| { let mut l = list.to_vec(); l.sort(); l };
    together(url, &format!("getSignaturesForAddress (up to slot {up_to})"), |u| signatures_of(u, address, up_to, failed, older), |a, b| (sorted(&a) == sorted(&b)).then_some(a))
}
fn signatures_of(url: &str, address: &str, up_to: u64, failed: bool, older: Older) -> Res<Vec<(String, u64)>> {
    let mut out: Vec<(String, u64)> = Vec::new();
    let mut before: Option<String> = None;
    'pages: loop {
        let mut opts = json!({"limit": 1000, "commitment": COMMITMENT});
        if let Some(b) = &before { opts["before"] = json!(b); }
        let page = rpc_to(url, "getSignaturesForAddress", &json!([address, opts]), &[])?.unwrap_or(Value::Null).as_array().cloned()
            .ok_or_else(|| refusal("endpoint-failed", "getSignaturesForAddress: not a list"))?;
        for s in &page {
            let sig = s["signature"].as_str().ok_or_else(|| refusal("endpoint-failed", "getSignaturesForAddress: no signature"))?;
            before = Some(sig.to_string());
            let slot = s["slot"].as_u64().ok_or_else(|| refusal("endpoint-failed", "getSignaturesForAddress: no slot"))?;
            if older(slot, s["blockTime"].as_i64()) { break 'pages; }
            if (failed || s["err"].is_null()) && slot <= up_to { out.push((sig.to_string(), slot)); }
        }
        if page.len() < 1000 { break; }
    }
    out.reverse();
    Ok(out)
}

/// One instruction: its program, its accounts, its data, and the top-level instruction it ran under (itself, or the
/// one that called it). A proof's offset counts from that top-level instruction.
pub struct Ix { pub program: String, pub accounts: Vec<String>, pub data: Vec<u8>, pub top: usize }

/// One transaction, fetched once: when, where, every instruction (those a program called as well), who paid the fee.
pub struct Tx { pub time: i64, pub slot: u64, pub ixs: Vec<Ix>, pub payer: String, pub fee: u64, keys: Vec<String>, meta: Value }

impl Tx {
    /// Several, in the order asked.
    pub fn fetch_all(url: &str, sigs: &[(String, u64)]) -> Res<Vec<Tx>> { PACE.together(sigs, |(sig, _)| Tx::fetch(url, sig)) }
    pub fn fetch(url: &str, sig: &str) -> Res<Tx> {
        let tx = rpc(url, "getTransaction", json!([sig, {"encoding": "json", "commitment": COMMITMENT, "maxSupportedTransactionVersion": 1}]))?;
        let broken = |what: &str| refusal("endpoint-failed", format!("getTransaction {sig}: {what}"));
        if tx.is_null() { return Err(broken("not found")); }
        let msg = &tx["transaction"]["message"];
        // the account list: the message's own keys, then those a versioned transaction loads from lookup tables
        let mut keys: Vec<String> = msg["accountKeys"].as_array().ok_or_else(|| broken("no account keys"))?
            .iter().filter_map(|k| k.as_str().map(String::from)).collect();
        for part in ["writable", "readonly"] {
            keys.extend(tx["meta"]["loadedAddresses"][part].as_array().into_iter().flatten().filter_map(|k| k.as_str().map(String::from)));
        }
        let parse = |ix: &Value, top: usize| -> Res<Ix> {
            let key = |i: &Value| i.as_u64().and_then(|i| keys.get(i as usize)).cloned().ok_or_else(|| broken("an account index out of range"));
            Ok(Ix {
                program: key(&ix["programIdIndex"])?,
                accounts: ix["accounts"].as_array().into_iter().flatten().map(key).collect::<Res<_>>()?,
                data: bs58::decode(ix["data"].as_str().unwrap_or("")).into_vec().map_err(|_| broken("instruction data is not base58"))?,
                top,
            })
        };
        let mut ixs = Vec::new();
        for (i, ix) in msg["instructions"].as_array().into_iter().flatten().enumerate() {
            ixs.push(parse(ix, i)?);
            // what that instruction called, in order
            for inner in tx["meta"]["innerInstructions"].as_array().into_iter().flatten().filter(|g| g["index"].as_u64() == Some(i as u64)) {
                for ix in inner["instructions"].as_array().into_iter().flatten() { ixs.push(parse(ix, i)?); }
            }
        }
        Ok(Tx {
            // never a time of its own making: a movement dated 1970 would drop out of its month without a word
            time: tx["blockTime"].as_i64().ok_or_else(|| broken("no time"))?, slot: tx["slot"].as_u64().ok_or_else(|| broken("no slot"))?, ixs,
            payer: keys.first().cloned().unwrap_or_default(), fee: tx["meta"]["fee"].as_u64().unwrap_or(0), keys, meta: tx["meta"].clone(),
        })
    }

    /// A top-level instruction: the first of those that ran under it.
    pub fn top_level(&self, i: usize) -> Option<&Ix> { self.ixs.iter().find(|x| x.top == i) }

    /// What the payer wrote on the transfer at `i`: the memo right before it, where Token-2022 wants one on an account that
    /// requires them; or, where it is the only transfer in the transaction, the only memo in it.
    pub fn memo(&self, i: usize) -> Option<String> {
        let (ix, memo) = (&self.ixs[i], |x: &&Ix| MEMO.contains(&x.program.as_str()));
        let under = i > 0 && self.ixs[i - 1].top == ix.top;                // a program called it: what that called just before
        let before = if under { self.ixs.get(i - 1) } else { ix.top.checked_sub(1).and_then(|t| self.top_level(t)) };
        let only = || { let mut all = self.ixs.iter().filter(memo); all.next().filter(|_| all.next().is_none() && self.ixs.iter().filter(|x| is_transfer(x)).count() == 1) };
        noted(std::str::from_utf8(&before.filter(memo).or_else(only)?.data).ok()?)
    }

    /// An account's public token balance step over the transaction, from the chain's own before and after balances.
    pub fn token_step(&self, account: &str) -> Option<i128> {
        let idx = self.keys.iter().position(|k| k == account)? as u64;
        let bal = |which: &str| -> i128 {
            self.meta[which].as_array().into_iter().flatten().find(|b| b["accountIndex"].as_u64() == Some(idx))
                .and_then(|b| b["uiTokenAmount"]["amount"].as_str()?.parse::<i128>().ok()).unwrap_or(0)
        };
        Some(bal("postTokenBalances") - bal("preTokenBalances"))
    }

    /// An address's SOL (lamports) before and after the transaction.
    pub fn lamports(&self, address: &str) -> Option<(i128, i128)> {
        let i = self.keys.iter().position(|k| k == address)?;
        Some((self.meta["preBalances"][i].as_i64()? as i128, self.meta["postBalances"][i].as_i64()? as i128))
    }
    /// What each account gained or lost in SOL (lamports), the fee apart.
    pub fn gains(&self) -> impl Iterator<Item = (&str, i128)> {
        self.keys.iter().filter_map(|k| self.lamports(k).map(|(before, after)| (k.as_str(), after - before + if *k == self.payer { self.fee as i128 } else { 0 })))
    }
}

/// Who owns each token account, looked up once (None: the account is closed, or not a token account).
pub struct Owners<'a> { url: &'a str, seen: HashMap<String, Option<String>> }
impl<'a> Owners<'a> {
    pub fn new(url: &'a str) -> Self { Owners { url, seen: HashMap::new() } }
    pub fn of(&mut self, account: &str) -> Res<Option<String>> {
        if let Some(o) = self.seen.get(account) { return Ok(o.clone()); }
        let owner = match account_of(self.url, account)? { Some(raw) if raw.len() >= 64 => Some(bs58::encode(&raw[32..64]).into_string()), _ => None };
        self.seen.insert(account.to_string(), owner.clone());
        Ok(owner)
    }
}
fn account_of(url: &str, address: &str) -> Res<Option<Vec<u8>>> {
    Ok(account_as(url, address, whose)?.1.filter(|(program, _)| program == TOKEN_2022).map(|(_, data)| data))
}

/// A mint's decimals, and whether it charges a transfer fee above zero; with the finalized slot it was read at.
pub struct Mint { pub decimals: u32, pub fee: bool }
pub fn mint(url: &str, address: &str) -> Res<(u64, Mint)> {
    let (slot, found) = account_as(url, address, terms)?;
    let raw = found.filter(|(program, _)| program == TOKEN_2022).map(|(_, raw)| raw)
        .ok_or_else(|| refusal("request-invalid", format!("{address} is not a Token-2022 mint")))?;
    if raw.len() < 82 || (raw.len() > 165 && raw[165] != 1) { return Err(refusal("request-invalid", format!("{address} is not a Token-2022 mint"))); }
    // the fee schedule now and the next one: (epoch 8, maximum fee 8, basis points 2), each after 72 bytes of authorities
    let fee = extension(&raw, EXT_TRANSFER_FEE_CONFIG).map(|e| [72, 90].iter().any(|&at| e.len() >= at + 18
        && u64le(&e[at + 8..]) > 0 && u16::from_le_bytes([e[at + 16], e[at + 17]]) > 0)).unwrap_or(false);
    Ok((slot, Mint { decimals: raw[44] as u32, fee }))
}

/// A payment of a Token-2022 token, in the open or confidential.
fn is_transfer(ix: &Ix) -> bool {
    ix.program == TOKEN_2022 && match (ix.data.first(), ix.data.get(1)) { (Some(&(TRANSFER | TRANSFER_CHECKED)), _) => true, (Some(&CT), Some(&(CT_TRANSFER | CT_TRANSFER_WITH_FEE))) => true, _ => false }
}

/// What a stranger wrote on a payment, fit to be kept, as core/spec.ts has it: one line, no control characters or marks that
/// turn text around, at most 200 characters.
pub fn noted(text: &str) -> Option<String> {
    let hostile = |c: char| matches!(c, '\0'..='\x1f' | '\x7f'..='\u{9f}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}');
    let line = text.split(hostile).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    let kept: String = line.trim().chars().take(200).collect();
    Some(kept.trim().to_string()).filter(|s| !s.is_empty())
}

/// 32 bytes, unless all zero (Token-2022's "none").
pub fn key32(b: &[u8]) -> Option<[u8; 32]> { let k: [u8; 32] = b.try_into().ok()?; (k != [0; 32]).then_some(k) }
pub fn u64le(b: &[u8]) -> u64 { u64::from_le_bytes(b[..8].try_into().unwrap()) }

/// An amount in the token's own units, as a decimal string.
pub fn units(x: i128, d: u32) -> String {
    if d == 0 { return x.to_string(); }
    let s = 10i128.pow(d);
    format!("{}{}.{:0w$}", if x < 0 { "-" } else { "" }, x.abs() / s, x.abs() % s, w = d as usize)
}

/// Unix seconds as "YYYY-MM-DD HH:MM:SS" UTC (days-from-civil, inverted).
fn utc(t: i64) -> String {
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
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}", secs / 3600, secs % 3600 / 60, secs % 60)
}
pub fn iso(t: i64) -> String { format!("{}Z", utc(t).replace(' ', "T")) }

/// "YYYY-MM-DDTHH:MM:SS[.fff]Z" as Unix seconds (a fraction counts as the next second: the time is not yet reached).
pub fn unix(s: &str) -> Option<i64> {
    let s = s.strip_suffix('Z')?;
    let (date, time) = s.split_once('T')?;
    let (time, frac) = time.split_once('.').map(|(t, f)| (t, f.chars().any(|c| c != '0'))).unwrap_or((time, false));
    let d: Vec<i64> = date.split('-').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    let t: Vec<i64> = time.split(':').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    if d.len() != 3 || t.len() != 3 { return None; }
    let (y, m) = if d[1] <= 2 { (d[0] - 1, d[1] + 9) } else { (d[0], d[1] - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d[2] - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + t[0] * 3600 + t[1] * 60 + t[2] + frac as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ix(program: &str, data: &[u8], top: usize) -> Ix { Ix { program: program.into(), accounts: vec![], data: data.into(), top } }
    fn tx(ixs: Vec<Ix>) -> Tx { Tx { time: 0, slot: 0, ixs, payer: String::new(), fee: 0, keys: vec![], meta: Value::Null } }
    const PAY: [u8; 2] = [CT, CT_TRANSFER];

    #[test]
    fn two_endpoints_give_one_answer_or_none() {
        let (account, all) = (|slot: u64, data: &[u8]| -> Account { (slot, Some(("T".into(), data.to_vec()))) }, <[u8]>::to_vec as fn(&[u8]) -> Vec<u8>);
        assert_eq!(one_account(account(9, b"aa"), account(7, b"aa"), all).unwrap().0, 7, "the earlier state, where both are the same");
        assert!(one_account(account(9, b"aa"), account(7, b"ab"), all).is_none());
        assert!(one_account(account(9, b"aa"), (9, None), all).is_none());
        assert_eq!(one_account((9, None), (7, None), all), Some((7, None)));
        assert!(one_account((9, Some(("T".into(), vec![1]))), (9, Some(("U".into(), vec![1]))), all).is_none(), "another program's");
        // a busy one: its balance, or a mint's supply, has moved between the two
        let held = |owner: u8, amount: u8| { let mut a = vec![0u8; 165]; a[40] = owner; a[64] = amount; a };
        assert!(one_account(account(9, &held(1, 5)), account(7, &held(1, 6)), whose).is_some() && one_account(account(9, &held(1, 5)), account(7, &held(2, 5)), whose).is_none());
        assert!(one_account(account(9, &held(1, 5)), account(7, &held(1, 6)), all).is_none(), "of the account that is read, all of it counts");
        let mint = |supply: u8, decimals: u8| { let mut m = vec![0u8; 82]; m[36] = supply; m[44] = decimals; m };
        assert!(one_account(account(9, &mint(1, 6)), account(7, &mint(2, 6)), terms).is_some() && one_account(account(9, &mint(1, 6)), account(7, &mint(1, 9)), terms).is_none());
        // and one that takes a fee: what it has withheld moves, what it charges does not
        let fee = |withheld: u8, points: u8| { let mut m = vec![0u8; 166 + 4 + 108]; m[165] = 1; m[166] = 1; m[168] = 108; m[170 + 64] = withheld; m[170 + 106] = points; m };
        assert!(one_account(account(9, &fee(1, 9)), account(7, &fee(2, 9)), terms).is_some() && one_account(account(9, &fee(1, 9)), account(7, &fee(1, 8)), terms).is_none());
        assert_eq!(one_of("getSlot", json!(9), json!(7)), Some(json!(7)));
        assert!(one_of("getSlot", json!(9), Value::Null).is_none());
        assert!(one_of("getBlockTime", json!(1), json!(2)).is_none());
        let tx = |change: &dyn Fn(&mut Value)| { let mut t = json!({ "slot": 5, "blockTime": 1, "transaction": { "signatures": ["s"], "message": { "accountKeys": ["a", "b"], "instructions": [{ "programIdIndex": 1, "accounts": [0], "data": "x", "stackHeight": null }] } },
            "meta": { "err": null, "fee": 5000, "preBalances": [2, 1], "postBalances": [1, 1], "preTokenBalances": [], "postTokenBalances": [{ "accountIndex": 1, "mint": "m", "uiTokenAmount": { "amount": "7", "uiAmountString": "7" } }], "innerInstructions": [{ "index": 0, "instructions": [{ "programIdIndex": 1, "accounts": [0], "data": "y", "stackHeight": 2 }] }] } }); change(&mut t); t };
        let same = |change: &dyn Fn(&mut Value)| one_of("getTransaction", tx(&|_| {}), tx(change)).is_some();
        assert!(same(&|t| { t["meta"]["logMessages"] = json!(["said"]); t["meta"]["computeUnitsConsumed"] = json!(1); t["meta"]["loadedAddresses"] = json!({ "writable": [], "readonly": [] }); t["meta"]["innerInstructions"][0]["instructions"][0]["stackHeight"] = Value::Null; t["version"] = json!(0); }), "what endpoints word each in its own way");
        for (what, change) in [("the slot", (|t| t["slot"] = json!(6)) as fn(&mut Value)), ("the time", |t| t["blockTime"] = json!(2)), ("an account", |t| t["transaction"]["message"]["accountKeys"][0] = json!("c")), ("the data", |t| t["transaction"]["message"]["instructions"][0]["data"] = json!("z")),
            ("what a program called", |t| t["meta"]["innerInstructions"] = json!([])), ("a token balance", |t| t["meta"]["postTokenBalances"][0]["uiTokenAmount"]["amount"] = json!("8")), ("a balance", |t| t["meta"]["postBalances"][0] = json!(2)), ("that it failed", |t| t["meta"]["err"] = json!("x")), ("all of it", |t| *t = Value::Null)] {
            assert!(!same(&change), "{what}");
        }
    }
    #[test]
    fn a_memo_is_the_transfers_it_stands_before() {
        let two = tx(vec![ix(MEMO[0], b"INV-1", 0), ix(TOKEN_2022, &PAY, 1), ix(MEMO[2], b"INV-2", 2), ix(TOKEN_2022, &PAY, 3), ix(TOKEN_2022, &PAY, 4)]);
        assert_eq!([1, 3, 4].map(|i| two.memo(i)), [Some("INV-1".into()), Some("INV-2".into()), None], "each its own, and the third none");
        assert!(MEMO.iter().all(|m| is_address(m)));
        // a program that pays for someone: what it called just before the transfer
        let called = tx(vec![ix("program", b"x", 0), ix(MEMO[0], b"INV-3", 0), ix(TOKEN_2022, &PAY, 0), ix(TOKEN_2022, &[TRANSFER, 1], 1)]);
        assert_eq!([2, 3].map(|i| called.memo(i)), [Some("INV-3".into()), None]);
    }
    #[test]
    fn elsewhere_it_counts_only_where_it_can_mean_nothing_else() {
        let last = |memos: &[&[u8]]| { let mut all = vec![ix(TOKEN_2022, &PAY, 0)]; for (i, m) in memos.iter().enumerate() { all.push(ix(MEMO[0], m, i + 1)); } tx(all).memo(0) };
        assert_eq!(last(&[b"INV-4"]), Some("INV-4".into()));
        assert_eq!(last(&[b"INV-4", b"INV-5"]), None, "of two, neither");
        assert_eq!(last(&[]), None);
        assert_eq!(last(&[&[0xff, 0xfe]]), None, "what is not text is not a note");
    }
    #[test]
    fn a_strangers_words_are_one_plain_line() {
        assert_eq!(noted("  INV-6\r\n\u{202e}paid\0\u{200b} twice "), Some("INV-6 paid  twice".into()));
        assert_eq!(noted("\n\u{feff} "), None);
        assert_eq!(noted(&"\u{1f600}".repeat(300)).map(|s| s.chars().count()), Some(200), "cut between characters");
    }
}
