//! THE BOOKS: a company's confidential stablecoin account, decrypted with the company's own key and tied out.
//!
//!     cbooks-solana export-keys <wallet keypair> <keys folder>
//!     cbooks-solana <rpc url> <keys folder> <token account> <plan file> <names file> [--csv ledger.csv] [--journal journal.csv]
//!
//! Reads the chain and nothing else. The books need only the company's two DECRYPTION keys, never the wallet key that
//! moves money: `export-keys` derives them once from the wallet exactly as the wallet does (`derive_confidential_keys`,
//! empty seed, as spl-token-cli 5.7) and writes `elgamal.json` (reads every amount) and `aes.json` (reads the
//! available balance) into a folder; neither can sign or spend. Given a keypair file instead of a folder, the books
//! derive the keys themselves and say so. Nothing leaves the machine.
//!
//! Every confidential amount is read TWO independent ways where the chain allows it, and they must agree:
//!   - a payment OUT: the step between two balances only the company can decrypt (the transfer carries the sender's
//!     new balance under its own AES key), and the amount itself, decrypted with the company's ElGamal key from the
//!     transfer's ciphertext-validity proof (the sender's handle);
//!   - a payment IN: the amount from the same proof (the recipient's handle); then, when the company applies its
//!     pending balance, the step in its available balance must equal every deposit and payment in since the last one.
//! Then the closing balances (confidential available, confidential pending, public) decrypted from the account's own
//! state must equal what the movements add up to, and every movement must match a line of the plan (what the company
//! meant to do). Anything that does not is printed, and the run exits 1.

use base64::Engine;
use serde_json::{json, Value};
use solana_keypair::read_keypair_file;
use solana_signer::EncodableKey;
use solana_zk_sdk::encryption::auth_encryption::{AeCiphertext, AeKey};
use solana_zk_sdk::encryption::derivation::derive_confidential_keys;
use solana_zk_sdk::encryption::elgamal::{ElGamalCiphertext, ElGamalKeypair};
use solana_zk_sdk::encryption::grouped_elgamal::GroupedElGamalCiphertext;
use std::collections::HashMap;
use std::io::Write;

const TOKEN_2022: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ZK_PROOF: &str = "ZkE1Gama1Proof11111111111111111111111111111";
// Token instructions in the open.
const TRANSFER: u8 = 3;
const MINT_TO: u8 = 7;
const TRANSFER_CHECKED: u8 = 12;
const MINT_TO_CHECKED: u8 = 14;
// The confidential transfer extension (Token-2022 instruction 27) and its own instructions.
const CT: u8 = 27;
const CT_DEPOSIT: u8 = 5;
const CT_WITHDRAW: u8 = 6;
const CT_TRANSFER: u8 = 7;
// The FEE form of a confidential payment: every payment on a mint with a transfer fee set, even at 0 (PYUSD and USDG on
// mainnet, read 29 Nov). Its data starts like a plain transfer's (new balance, auditor amount, then the equality and
// ciphertext-validity proof offsets), and its proof accounts sit in the same places, so both reads are the same. The
// recipient receives the amount less the fee; with a fee above 0 the apply check would show the difference.
const CT_TRANSFER_WITH_FEE: u8 = 13;
const CT_APPLY: u8 = 8;
// The ZK ElGamal proof program's instruction that carries a transfer's amount for sender, recipient and auditor.
const VERIFY_3_HANDLES_BATCHED: u8 = 12;
const AE: usize = 36;
const LO_BITS: u32 = 16;
// The confidential account extension in an account's TLV data, and its fields' places.
const EXT_CT_ACCOUNT: u16 = 5;
const PENDING_LO: usize = 33;
const PENDING_HI: usize = 97;
const DECRYPTABLE: usize = 225;

struct Keys { ae: AeKey, elgamal: ElGamalKeypair, pubkey: [u8; 32] }

/// One JSON-RPC call. Public endpoints limit how fast they answer (HTTP 429): wait and ask again, longer each time,
/// rather than give up; a request that still fails after about two minutes stops the books.
fn rpc(url: &str, method: &str, params: Value) -> Value {
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let mut wait = std::time::Duration::from_millis(500);
    for attempt in 0.. {
        match ureq::post(url).send_json(body.clone()) {
            Ok(r) => {
                let res: Value = r.into_json().expect("rpc json");
                if let Some(e) = res.get("error") {
                    // Some endpoints report rate limits inside the JSON (code 429 or -32429).
                    let code = e["code"].as_i64().unwrap_or(0);
                    if (code == 429 || code == -32429) && attempt < 10 { std::thread::sleep(wait); wait = (wait * 2).min(std::time::Duration::from_secs(30)); continue; }
                    panic!("{method}: {e}");
                }
                return res["result"].clone();
            }
            Err(ureq::Error::Status(429, _)) | Err(ureq::Error::Transport(_)) if attempt < 10 => {
                std::thread::sleep(wait);
                wait = (wait * 2).min(std::time::Duration::from_secs(30));
            }
            Err(e) => panic!("{method}: {e}"),
        }
    }
    unreachable!()
}

fn ae_decrypt(k: &Keys, b: &[u8]) -> Option<u64> { AeCiphertext::from_bytes(b).and_then(|c| k.ae.decrypt(&c)) }
fn eg_decrypt(k: &Keys, b: &[u8]) -> Option<u64> { ElGamalCiphertext::from_bytes(b).and_then(|c| k.elgamal.secret().decrypt_u32(&c)) }
fn u64le(b: &[u8]) -> u64 { u64::from_le_bytes(b[..8].try_into().unwrap()) }

fn units(x: i128, d: u32) -> String {
    let s = 10i128.pow(d);
    let sign = if x < 0 { "-" } else { "" };
    format!("{sign}{}.{:0w$}", x.abs() / s, x.abs() % s, w = d as usize)
}

/// Unix seconds to "YYYY-MM-DD HH:MM:SS" UTC (days-from-civil, inverted).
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

/// The transfer's amount for one party (0 = sender, 1 = recipient), from its ciphertext-validity proof. The proof sits
/// either in the same transaction (a non-zero offset) or in a context account a transaction before created.
fn proof_amount(url: &str, k: &Keys, ix_data: &[u8], accts: &[String], tx_ixs: &[(String, Vec<String>, Vec<u8>)], at: usize, who: usize) -> Result<u64, String> {
    let offset = ix_data[2 + AE + 64 + 64 + 1] as i8;
    let ctx: Vec<u8> = if offset != 0 {
        let j = (at as i64 + offset as i64) as usize;
        tx_ixs.get(j).map(|x| x.2.clone()).ok_or("proof instruction missing")?
    } else {
        let ctx_acct = accts.get(4).ok_or("no proof account")?;
        let sigs = rpc(url, "getSignaturesForAddress", json!([ctx_acct, {"limit": 20, "commitment": "confirmed"}]));
        let mut found = None;
        for s in sigs.as_array().unwrap() {
            for (prog, a, d) in tx_instructions(url, s["signature"].as_str().unwrap()).2 {
                if prog == ZK_PROOF && d.first() == Some(&VERIFY_3_HANDLES_BATCHED) && a.first() == Some(ctx_acct) {
                    found = Some(d);
                }
            }
        }
        found.ok_or("proof not found")?
    };
    if ctx.first() != Some(&VERIFY_3_HANDLES_BATCHED) || ctx.len() < 1 + 352 { return Err("not a transfer proof".into()); }
    let c = &ctx[1..];
    let party_key = &c[32 * who..32 * who + 32];
    if party_key != k.pubkey { return Err(format!("proof is for another key ({})", if who == 0 { "sender" } else { "recipient" })); }
    let part = |range: std::ops::Range<usize>| -> Option<u64> {
        let g = GroupedElGamalCiphertext::<3>::from_bytes(&c[range])?;
        let e = g.to_elgamal_ciphertext(who).ok()?;
        k.elgamal.secret().decrypt_u32(&e)
    };
    let lo = part(96..224).ok_or("could not decrypt the low part")?;
    let hi = part(224..352).ok_or("could not decrypt the high part")?;
    Ok(lo + (hi << LO_BITS))
}

fn b58(s: &str) -> Vec<u8> { bs58::decode(s).into_vec().unwrap() }

/// The account's token balance step over a transaction, from the chain's own before and after balances.
fn token_step(url: &str, sig: &str, account: &str) -> Option<i128> {
    let tx = rpc(url, "getTransaction", json!([sig, {"encoding": "json", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}]));
    let mut keys: Vec<String> = tx["transaction"]["message"]["accountKeys"].as_array()?.iter().filter_map(|k| k.as_str().map(String::from)).collect();
    for part in ["writable", "readonly"] {
        for k in tx["meta"]["loadedAddresses"][part].as_array().cloned().unwrap_or_default() { keys.push(k.as_str()?.to_string()); }
    }
    let idx = keys.iter().position(|k| k == account)? as u64;
    let bal = |which: &str| -> i128 {
        tx["meta"][which].as_array().into_iter().flatten()
            .find(|b| b["accountIndex"].as_u64() == Some(idx))
            .and_then(|b| b["uiTokenAmount"]["amount"].as_str()?.parse::<i128>().ok()).unwrap_or(0)
    };
    Some(bal("postTokenBalances") - bal("preTokenBalances"))
}

/// Who paid a transaction's network fee (its first signer) and how much, in lamports (SOL / 1e9).
fn tx_fee(url: &str, sig: &str) -> (String, u64) {
    let tx = rpc(url, "getTransaction", json!([sig, {"encoding": "json", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}]));
    let payer = tx["transaction"]["message"]["accountKeys"][0].as_str().unwrap_or("").to_string();
    (payer, tx["meta"]["fee"].as_u64().unwrap_or(0))
}

/// A transaction's block time, slot, and its top-level instructions as (program, accounts, data).
fn tx_instructions(url: &str, sig: &str) -> (i64, u64, Vec<(String, Vec<String>, Vec<u8>)>) {
    let tx = rpc(url, "getTransaction", json!([sig, {"encoding": "json", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}]));
    let msg = &tx["transaction"]["message"];
    let keys: Vec<String> = msg["accountKeys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect();
    let ixs = msg["instructions"].as_array().unwrap().iter().map(|ix| {
        let prog = keys[ix["programIdIndex"].as_u64().unwrap() as usize].clone();
        let accts = ix["accounts"].as_array().unwrap().iter().map(|i| keys[i.as_u64().unwrap() as usize].clone()).collect();
        (prog, accts, b58(ix["data"].as_str().unwrap_or("")))
    }).collect();
    (tx["blockTime"].as_i64().unwrap_or(0), tx["slot"].as_u64().unwrap_or(0), ixs)
}

/// Derive the two decryption keys from the wallet once and write them, readable by this user only.
fn export_keys(wallet: &str, dir: &str) {
    use std::os::unix::fs::PermissionsExt;
    let signer = read_keypair_file(wallet).expect("wallet keypair");
    let (elgamal, ae) = derive_confidential_keys(&signer, b"").expect("derive keys");
    let dir = std::path::Path::new(dir);
    std::fs::create_dir_all(dir).expect("keys folder");
    for (file, write) in [("elgamal.json", elgamal.write_to_file(dir.join("elgamal.json"))), ("aes.json", ae.write_to_file(dir.join("aes.json")))] {
        write.unwrap_or_else(|e| panic!("writing {file}: {e}"));
        std::fs::set_permissions(dir.join(file), std::fs::Permissions::from_mode(0o600)).expect("permissions");
    }
    println!("wrote {0}/elgamal.json and {0}/aes.json (decryption only; they cannot sign or spend)", dir.display());
}

/// A new auditor ElGamal key pair, written to <folder>/elgamal.json (this user only); prints the public key in the
/// base64 form `spl-token update-confidential-transfer-settings --auditor-pubkey` takes.
fn auditor_key(dir: &str) {
    use std::os::unix::fs::PermissionsExt;
    let k = ElGamalKeypair::new_rand();
    let dir = std::path::Path::new(dir);
    std::fs::create_dir_all(dir).expect("folder");
    k.write_to_file(dir.join("elgamal.json")).expect("write");
    std::fs::set_permissions(dir.join("elgamal.json"), std::fs::Permissions::from_mode(0o600)).expect("permissions");
    println!("{}", base64::engine::general_purpose::STANDARD.encode(k.pubkey().to_bytes()));
}

/// THE AUDITOR'S VIEW: every confidential transfer of a mint, decrypted with the mint's auditor key. A transfer
/// carries its amount encrypted to the auditor in two parts (low 16 bits, high 32) in the instruction itself.
///     cbooks-solana audit <rpc url> <auditor keys folder> <mint> <names file> [--csv file]
fn audit(url: &str, dir: &str, mint: &str, names_file: &str, csv: Option<&String>) {
    let k = ElGamalKeypair::read_from_file(std::path::Path::new(dir).join("elgamal.json")).expect("auditor elgamal.json");
    let mut names: HashMap<String, String> = HashMap::new();
    for line in std::fs::read_to_string(names_file).unwrap_or_default().lines() {
        if let Some((key, v)) = line.split_once('=') { if let Some(n) = key.strip_prefix("ACCT_") { names.insert(v.trim().into(), n.into()); } }
    }
    let name = |acct: &str| names.get(acct).cloned().unwrap_or_else(|| format!("{}…", &acct[..6.min(acct.len())]));
    let mut sigs: Vec<String> = Vec::new();
    let mut before: Option<String> = None;
    loop {
        let mut opts = json!({"limit": 1000, "commitment": "confirmed"});
        if let Some(b) = &before { opts["before"] = json!(b); }
        let page = rpc(url, "getSignaturesForAddress", json!([mint, opts]));
        let page = page.as_array().cloned().unwrap_or_default();
        if page.is_empty() { break; }
        for s in &page { sigs.push(s["signature"].as_str().unwrap().to_string()); }
        before = sigs.last().cloned();
        if page.len() < 1000 { break; }
    }
    sigs.reverse();
    let mut out: Vec<String> = vec!["time_utc,transaction,from,to,amount,checks".into()];
    let (mut n, mut failed) = (0, 0);
    for sig in &sigs {
        let (bt, _slot, ixs) = tx_instructions(url, sig);
        for (prog, accts, data) in &ixs {
            if prog != TOKEN_2022 || data.len() < 166 || data[0] != CT || (data[1] != CT_TRANSFER && data[1] != CT_TRANSFER_WITH_FEE) || accts.get(1).map(String::as_str) != Some(mint) { continue; }
            let lo = eg_decrypt_with(&k, &data[38..102]);
            let hi = eg_decrypt_with(&k, &data[102..166]);
            let (amount, checks) = match (lo, hi) {
                (Some(l), Some(h)) => (units((l + (h << LO_BITS)) as i128, 6), "decrypted with the auditor key".to_string()),
                _ => { failed += 1; (String::new(), "COULD NOT decrypt (not this mint's auditor key, or no auditor set)".to_string()) }
            };
            n += 1;
            println!("{}  {}  {:<9} -> {:<9} {:>14}  {}", utc(bt), &sig[..8], name(&accts[0]), name(&accts[2]), amount, checks);
            out.push(format!("{}Z,{sig},{},{},{amount},{checks}", utc(bt).replace(' ', "T"), name(&accts[0]), name(&accts[2])));
        }
    }
    if let Some(path) = csv { std::fs::write(path, out.join("\n") + "\n").expect("csv"); println!("written: {path}"); }
    println!("{n} confidential transfers on this mint, {} decrypted by the auditor", n - failed);
    if failed > 0 { std::process::exit(1); }
}

/// THE FEE COIN'S BOOKS: a wallet's SOL, every transaction that changed it, tied out. Each transaction's change is
/// read from the chain's own before and after balances; each must start where the last ended (a gap means missing
/// history), the fee is split out when the wallet paid it, and the last balance must equal the chain's.
///     cbooks-solana coins <rpc url> <wallet address> [--csv file]
fn coins(url: &str, wallet: &str, csv: Option<&String>) {
    let mut sigs: Vec<String> = Vec::new();
    let mut before: Option<String> = None;
    loop {
        let mut opts = json!({"limit": 1000, "commitment": "confirmed"});
        if let Some(b) = &before { opts["before"] = json!(b); }
        let page = rpc(url, "getSignaturesForAddress", json!([wallet, opts])).as_array().cloned().unwrap_or_default();
        if page.is_empty() { break; }
        for s in &page { sigs.push(s["signature"].as_str().unwrap().to_string()); }
        before = sigs.last().cloned();
        if page.len() < 1000 { break; }
    }
    sigs.reverse();
    let sol = |l: i128| format!("{}{}.{:09}", if l < 0 { "-" } else { "" }, l.abs() / 1_000_000_000, l.abs() % 1_000_000_000);
    let mut out = vec!["time_utc,transaction,change,fee,other,balance_after,checks".to_string()];
    let (mut running, mut fees, mut ins, mut outs, mut gaps): (Option<i128>, i128, i128, i128, usize) = (None, 0, 0, 0, 0);
    for sig in &sigs {
        let tx = rpc(url, "getTransaction", json!([sig, {"encoding": "json", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}]));
        let mut keys: Vec<String> = tx["transaction"]["message"]["accountKeys"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect();
        for part in ["writable", "readonly"] {
            for k in tx["meta"]["loadedAddresses"][part].as_array().cloned().unwrap_or_default() { keys.push(k.as_str().unwrap().to_string()); }
        }
        let Some(i) = keys.iter().position(|k| k == wallet) else { continue };
        let pre = tx["meta"]["preBalances"][i].as_i64().unwrap_or(0) as i128;
        let post = tx["meta"]["postBalances"][i].as_i64().unwrap_or(0) as i128;
        let fee = if i == 0 { tx["meta"]["fee"].as_i64().unwrap_or(0) as i128 } else { 0 };
        let other = post - pre + fee;
        let checks = match running {
            Some(r) if r != pre => { gaps += 1; format!("GAP: the last balance was {}, this one starts at {}", sol(r), sol(pre)) }
            _ => "continues from the last".to_string(),
        };
        running = Some(post);
        fees += fee;
        if other > 0 { ins += other } else { outs += other }
        let t = utc(tx["blockTime"].as_i64().unwrap_or(0));
        out.push(format!("{}Z,{sig},{},{},{},{},{checks}", t.replace(' ', "T"), sol(post - pre), sol(-fee), sol(other), sol(post)));
    }
    let chain = rpc(url, "getBalance", json!([wallet, {"commitment": "confirmed"}]))["value"].as_i64().unwrap_or(0) as i128;
    let closing = running.unwrap_or(0);
    println!("{} transactions: in {} SOL, fees {} SOL, other out {} SOL (rent deposits, payments)", sigs.len(), sol(ins), sol(-fees), sol(outs));
    println!("balance from the transactions {} SOL, on the chain {} SOL: {}", sol(closing), sol(chain), if closing == chain { "agree" } else { "DISAGREE" });
    if let Some(path) = csv { std::fs::write(path, out.join("\n") + "\n").expect("csv"); println!("written: {path}"); }
    if gaps > 0 || closing != chain {
        println!("DOES NOT TIE OUT: {gaps} gaps in the history{}", if closing != chain { ", and the closing balance disagrees" } else { "" });
        std::process::exit(1);
    }
    println!("TIES OUT: every change to the wallet's SOL accounted for, the fees split out, the balance agrees with the chain.");
}

fn eg_decrypt_with(k: &ElGamalKeypair, b: &[u8]) -> Option<u64> { ElGamalCiphertext::from_bytes(b).and_then(|c| k.secret().decrypt_u32(&c)) }

struct Row { time: String, slot: u64, sig: String, movement: String, party: String, amount: i128, conf: Option<u64>, matched: String, checks: String }

fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.get(1).map(String::as_str) == Some("coins") && a.len() >= 4 {
        coins(&a[2], &a[3], a.iter().position(|x| x == "--csv").and_then(|i| a.get(i + 1)));
        return;
    }
    if a.get(1).map(String::as_str) == Some("auditor-key") && a.len() == 3 {
        auditor_key(&a[2]);
        return;
    }
    if a.get(1).map(String::as_str) == Some("audit") && a.len() >= 6 {
        audit(&a[2], &a[3], &a[4], &a[5], a.iter().position(|x| x == "--csv").and_then(|i| a.get(i + 1)));
        return;
    }
    if a.get(1).map(String::as_str) == Some("export-keys") && a.len() == 4 {
        export_keys(&a[2], &a[3]);
        return;
    }
    if a.len() < 6 {
        eprintln!("usage: cbooks-solana export-keys <wallet keypair> <keys folder>");
        eprintln!("       cbooks-solana <rpc url> <keys folder> <token account> <plan file> <names file> [--csv file] [--journal file]");
        std::process::exit(2);
    }
    let (url, key_file, account, plan_file, names_file) = (&a[1], &a[2], &a[3], &a[4], &a[5]);
    let flag = |f: &str| a.iter().position(|x| x == f).and_then(|i| a.get(i + 1)).cloned();
    let d: u32 = 6;

    let (elgamal, ae) = if std::path::Path::new(key_file).is_dir() {
        let dir = std::path::Path::new(key_file);
        let elgamal = ElGamalKeypair::read_from_file(dir.join("elgamal.json")).expect("elgamal.json in the keys folder");
        let ae = AeKey::read_from_file(dir.join("aes.json")).expect("aes.json in the keys folder");
        println!("keys: the exported decryption keys (no wallet key)");
        (elgamal, ae)
    } else {
        let signer = read_keypair_file(key_file).expect("keypair");
        println!("keys: derived from the WALLET keypair; `cbooks-solana export-keys` keeps the wallet key out of the books");
        derive_confidential_keys(&signer, b"").expect("derive keys")
    };
    let pubkey = elgamal.pubkey().to_bytes();
    let k = Keys { ae, elgamal, pubkey };

    let mut names: HashMap<String, String> = HashMap::new();
    for line in std::fs::read_to_string(names_file).unwrap_or_default().lines() {
        if let Some((key, v)) = line.split_once('=') {
            if let Some(n) = key.strip_prefix("ACCT_") { names.insert(v.trim().into(), n.into()); }
        }
    }
    let name = |acct: &str| names.get(acct).cloned().unwrap_or_else(|| format!("{}…", &acct[..6.min(acct.len())]));

    // The plan: "pay <who> <amount>", "receive <who> <amount>", "withdraw <amount>".
    let to_units = |s: &str| -> Option<u64> {
        let (w, f) = s.split_once('.').unwrap_or((s, "0"));
        Some(w.parse::<u64>().ok()? * 10u64.pow(d) + format!("{:0<6}", f)[..6].parse::<u64>().ok()?)
    };
    let mut plan: Vec<(String, String, u64, bool)> = std::fs::read_to_string(plan_file).expect("plan").lines().filter_map(|l| {
        let p: Vec<&str> = l.split_whitespace().collect();
        match p.as_slice() {
            [v @ ("pay" | "receive"), who, amt] => Some((v.to_string(), who.to_string(), to_units(amt)?, false)),
            [v @ ("withdraw" | "move"), amt] => Some((v.to_string(), String::new(), to_units(amt)?, false)),
            _ => None,
        }
    }).collect();
    let mut take = |verb: &str, who: &str, amt: u64| -> String {
        match plan.iter_mut().find(|p| !p.3 && p.0 == verb && p.1 == who && p.2 == amt) {
            Some(p) => { p.3 = true; format!("plan: {verb} {who}").trim().to_string() }
            None => format!("NOT IN PLAN: {verb} {who}").trim().to_string(),
        }
    };

    let sigs = rpc(url, "getSignaturesForAddress", json!([account, {"limit": 1000, "commitment": "confirmed"}]));
    let mut order: Vec<String> = sigs.as_array().unwrap().iter().filter(|s| s["err"].is_null())
        .map(|s| s["signature"].as_str().unwrap().to_string()).collect();
    order.reverse();

    let (mut avail, mut pending, mut public): (Option<u64>, i128, i128) = (Some(0), 0, 0);
    let mut rows: Vec<Row> = Vec::new();
    let mut problems: Vec<String> = Vec::new();
    let mut fees_seen: Vec<(String, String, String, u64)> = Vec::new();
    for sig in &order {
        let (bt, slot, ixs) = tx_instructions(url, sig);
        let (payer, fee) = tx_fee(url, sig);
        fees_seen.push((utc(bt), sig.clone(), payer, fee));
        for (i, (prog, accts, data)) in ixs.iter().enumerate() {
            if prog != TOKEN_2022 || data.is_empty() || !accts.contains(account) { continue; }
            let mut row = |movement: &str, party: String, amount: i128, matched: String, checks: String, conf: Option<u64>| {
                if matched.starts_with("NOT IN PLAN") || checks.contains("DISAGREE") || checks.contains("COULD NOT") {
                    problems.push(format!("{} {} {}: {} {}", &sig[..8], movement, party, matched, checks));
                }
                rows.push(Row { time: utc(bt), slot, sig: sig.clone(), movement: movement.into(), party, amount, conf, matched, checks });
            };
            match (data[0], data.get(1).copied()) {
                (MINT_TO | MINT_TO_CHECKED, _) if accts.get(1) == Some(account) => {
                    let amt = u64le(&data[1..]) as i128;
                    public += amt;
                    row("funded (public)", "issuer".into(), amt, "funding".into(), String::new(), avail);
                }
                (TRANSFER_CHECKED, _) | (TRANSFER, _) => {
                    let (src, dst) = if data[0] == TRANSFER { (0, 1) } else { (0, 2) };
                    let amt = u64le(&data[1..]) as i128;
                    // Read two: the account's balance step over the transaction, as the chain records it.
                    let check = |signed: i128| match token_step(url, sig, account) {
                        Some(step) if step == signed => "two reads agree".to_string(),
                        Some(step) => format!("TWO READS DISAGREE: transfer {} vs balance step {}", units(signed, d), units(step, d)),
                        None => "COULD NOT read the balance step".to_string(),
                    };
                    if accts.get(src) == Some(account) {
                        public -= amt;
                        let who = name(&accts[dst]);
                        let matched = take("pay", &who, amt as u64);
                        row("sent (public)", who, -amt, matched, check(-amt), avail);
                    }
                    if accts.get(dst) == Some(account) {
                        public += amt;
                        let who = name(&accts[src]);
                        let matched = take("receive", &who, amt as u64);
                        row("received (public)", who, amt, matched, check(amt), avail);
                    }
                }
                (CT, Some(CT_DEPOSIT)) => {
                    let amt = u64le(&data[2..]) as i128;
                    public -= amt; pending += amt;
                    row("public -> confidential", String::new(), 0, "-".into(), format!("{} to pending", units(amt, d)), avail);
                }
                (CT, Some(CT_TRANSFER)) | (CT, Some(CT_TRANSFER_WITH_FEE)) => {
                    let out = accts.first() == Some(account);
                    let party = name(&accts[if out { 2 } else { 0 }]);
                    let read2 = proof_amount(url, &k, data, accts, &ixs, i, if out { 0 } else { 1 });
                    if out {
                        let new = ae_decrypt(&k, &data[2..2 + AE]);
                        let step = match (avail, new) { (Some(b), Some(n)) if b >= n => Some(b - n), _ => None };
                        avail = new;
                        let (amt, checks) = match (step, &read2) {
                            (Some(s), Ok(p)) if s == *p => (Some(s), "two reads agree".to_string()),
                            (Some(s), Ok(p)) => (Some(s), format!("TWO READS DISAGREE: balance step {} vs proof {}", units(s as i128, d), units(*p as i128, d))),
                            (Some(s), Err(e)) => (Some(s), format!("proof: {e}")),
                            (None, Ok(p)) => (Some(*p), "COULD NOT decrypt the balance step".into()),
                            (None, Err(e)) => (None, format!("COULD NOT decrypt: {e}")),
                        };
                        // A payment to the bridge is the company moving its own money to another chain.
                        let (movement, matched) = if party == "bridge" {
                            ("to own account (confidential)", amt.map(|x| take("move", "", x)).unwrap_or("-".into()))
                        } else {
                            ("paid (confidential)", amt.map(|x| take("pay", &party, x)).unwrap_or("-".into()))
                        };
                        row(movement, party, -(amt.unwrap_or(0) as i128), matched, checks, avail);
                    } else {
                        match read2 {
                            Ok(amt) => {
                                pending += amt as i128;
                                let matched = take("receive", &party, amt);
                                row("received (confidential)", party, amt as i128, matched, "to pending".into(), avail);
                            }
                            Err(e) => row("received (confidential)", party, 0, "-".into(), format!("COULD NOT decrypt: {e}"), avail),
                        }
                    }
                }
                (CT, Some(CT_APPLY)) => {
                    let new = ae_decrypt(&k, &data[10..10 + AE]);
                    let came = match (avail, new) { (Some(b), Some(n)) if n >= b => Some((n - b) as i128), _ => None };
                    let checks = match came {
                        Some(c) if c == pending => "agrees with deposits and payments in".to_string(),
                        Some(c) => format!("DISAGREE: applied {} but deposits and payments in were {}", units(c, d), units(pending, d)),
                        None => "COULD NOT decrypt".into(),
                    };
                    pending = 0; avail = new;
                    row("pending -> available", String::new(), 0, "-".into(), checks, avail);
                }
                (CT, Some(CT_WITHDRAW)) => {
                    let amt = u64le(&data[2..]);
                    let new = ae_decrypt(&k, &data[11..11 + AE]);
                    let checks = match (avail, new) {
                        (Some(b), Some(n)) if b >= n && b - n == amt => "two reads agree".to_string(),
                        (Some(b), Some(n)) => format!("DISAGREE: balance step {} vs {}", units(b as i128 - n as i128, d), units(amt as i128, d)),
                        _ => "COULD NOT decrypt".into(),
                    };
                    avail = new; public += amt as i128;
                    let matched = take("withdraw", "", amt);
                    row("confidential -> public", String::new(), 0, matched, format!("{} to public; {checks}", units(amt as i128, d)), avail);
                }
                _ => {}
            }
        }
    }

    // Closing balances decrypted from the account's own state.
    let info = rpc(url, "getAccountInfo", json!([account, {"encoding": "base64", "commitment": "confirmed"}]));
    let raw = base64::engine::general_purpose::STANDARD.decode(info["value"]["data"][0].as_str().unwrap()).unwrap();
    let chain_public = u64le(&raw[64..]) as i128;
    let mint = bs58::encode(&raw[..32]).into_string();
    // Network fees: paid in SOL by whoever signs, so they never touch this token's balances. Listed for the company's
    // own transactions (signed by the account's owner); valuing them needs a SOL price, which these books do not have.
    let owner = bs58::encode(&raw[32..64]).into_string();
    let ours: Vec<&(String, String, String, u64)> = fees_seen.iter().filter(|f| f.2 == owner).collect();
    let lamports: u64 = ours.iter().map(|f| f.3).sum();
    println!("network fees (SOL)                 {} transactions signed by the account's owner paid {}.{:09} SOL; not in the books (needs a SOL price)",
        ours.len(), lamports / 1_000_000_000, lamports % 1_000_000_000);
    if let Some(path) = flag("--fees") {
        let mut f = std::fs::File::create(&path).expect("fees");
        writeln!(f, "rail,time_utc,transaction,token,amount,valued").unwrap();
        for (t, sig, _, fee) in &ours { writeln!(f, "solana,{}Z,{sig},SOL,{}.{:09},no (needs a SOL price)", t.replace(' ', "T"), fee / 1_000_000_000, fee % 1_000_000_000).unwrap(); }
        println!("fees written: {path}");
    }
    let (mut chain_avail, mut chain_pending) = (None, None);
    let mut has_confidential = false;   // a token account without the extension (many PYUSD accounts) has no private balance
    let mut i = 166;
    while i + 4 <= raw.len() {
        let t = u16::from_le_bytes([raw[i], raw[i + 1]]);
        let l = u16::from_le_bytes([raw[i + 2], raw[i + 3]]) as usize;
        if t == EXT_CT_ACCOUNT {
            has_confidential = true;
            let v = &raw[i + 4..i + 4 + l];
            chain_avail = ae_decrypt(&k, &v[DECRYPTABLE..DECRYPTABLE + AE]);
            chain_pending = match (eg_decrypt(&k, &v[PENDING_LO..PENDING_LO + 64]), eg_decrypt(&k, &v[PENDING_HI..PENDING_HI + 64])) {
                (Some(lo), Some(hi)) => Some((lo + (hi << LO_BITS)) as i128),
                _ => None,
            };
        }
        i += 4 + l;
    }

    println!("{:<19} {:<9} {:<24} {:<10} {:>14} {:>14}  {:<22} {}", "time (UTC)", "tx", "movement", "party", "amount", "conf. avail", "matched", "checks");
    for r in &rows {
        println!("{:<19} {:<9} {:<24} {:<10} {:>14} {:>14}  {:<22} {}", r.time, &r.sig[..8], r.movement, r.party,
            if r.amount == 0 { "-".into() } else { units(r.amount, d) }, r.conf.map(|x| units(x as i128, d)).unwrap_or("?".into()), r.matched, r.checks);
    }
    for p in plan.iter().filter(|p| !p.3) { problems.push(format!("IN PLAN, NOT DONE: {} {} {}", p.0, p.1, units(p.2 as i128, d))); }
    let close = |label: &str, ours: Option<i128>, chain: Option<i128>, problems: &mut Vec<String>| {
        let ok = ours.is_some() && ours == chain;
        println!("{label:<34} ours {:>14}  chain {:>14}  {}", ours.map(|x| units(x, d)).unwrap_or("?".into()), chain.map(|x| units(x, d)).unwrap_or("could not decrypt".into()), if ok { "agree" } else { "DISAGREE" });
        if !ok { problems.push(format!("{label}: does not agree with the chain")); }
    };
    println!();
    if has_confidential {
        close("confidential available", avail.map(|x| x as i128), chain_avail.map(|x| x as i128), &mut problems);
        close("confidential pending", Some(pending), chain_pending, &mut problems);
    } else {
        println!("{:<34} the account has no confidential balance (no confidential-transfer extension)", "confidential");
        if avail.unwrap_or(0) != 0 || pending != 0 { problems.push("confidential movements on an account with no confidential balance".into()); }
    }
    close("public", Some(public), Some(chain_public), &mut problems);
    if rows.is_empty() && (chain_public != 0 || chain_avail.unwrap_or(0) != 0 || chain_pending.unwrap_or(0) != 0) {
        problems.push("NO HISTORY: the RPC returned no transactions for an account that holds money; it may not keep old \
            transactions (use an RPC node with full history)".into());
    }
    println!("plan lines done                    {}/{}", plan.iter().filter(|p| p.3).count(), plan.len());

    if let Some(path) = flag("--csv") {
        let mut f = std::fs::File::create(&path).expect("csv");
        // The shared format (FORMAT.md): rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,…
        writeln!(f, "rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,balance_after,matched,checks").unwrap();
        for r in &rows {
            let moved = |s: &str| to_units(s.split_whitespace().next().unwrap_or("0")).unwrap_or(0) as i128;
            let (movement, visibility, amount) = match r.movement.as_str() {
                "funded (public)" => ("funded", "public", r.amount),
                "public -> confidential" => ("public to private", "private", moved(&r.checks)),
                "confidential -> public" => ("private to public", "public", moved(&r.checks)),
                "paid (confidential)" => ("paid", "private", r.amount),
                "to own account (confidential)" => ("to own account", "private", r.amount),
                "received (confidential)" => ("received", "private", r.amount),
                "sent (public)" => ("paid", "public", r.amount),
                "received (public)" => ("received", "public", r.amount),
                other => (other, "", r.amount),
            };
            writeln!(f, "solana,{mint},{account},{}Z,{},{},{movement},{visibility},{},{},{},\"{}\",\"{}\"", r.time.replace(' ', "T"), r.slot, r.sig,
                r.party, units(amount, d), r.conf.map(|x| units(x as i128, d)).unwrap_or_default(), r.matched, r.checks.replace('"', "'")).unwrap();
        }
        println!("ledger written: {path}");
    }
    if let Some(path) = flag("--journal") {
        // Double entry, one journal per movement. Account names are defaults; map them to the company's chart.
        let (conf, publ, pay, recv, fund) = ("Stablecoin - Solana private", "Stablecoin - Solana public", "Contractor payments", "Customer receipts", "Funding clearing");
        let mut f = std::fs::File::create(&path).expect("journal");
        writeln!(f, "rail,date,journal,narration,account,debit,credit,party,reference").unwrap();
        let (mut dr, mut cr) = (0i128, 0i128);
        let mut post = |f: &mut std::fs::File, n: usize, r: &Row, narration: &str, debit_acct: &str, credit_acct: &str, amt: i128| {
            let date = &r.time[..10];
            writeln!(f, "solana,{date},SOL-{n:04},{narration},{debit_acct},{},,{},{}", units(amt, d), r.party, r.sig).unwrap();
            writeln!(f, "solana,{date},SOL-{n:04},{narration},{credit_acct},,{},{},{}", units(amt, d), r.party, r.sig).unwrap();
            dr += amt; cr += amt;
        };
        let mut n = 0;
        for r in &rows {
            let amt_of = |s: &str| -> i128 { to_units(s.split_whitespace().next().unwrap_or("0")).unwrap_or(0) as i128 };
            n += 1;
            match r.movement.as_str() {
                "funded (public)" => post(&mut f, n, r, "Funding received", publ, fund, r.amount),
                "public -> confidential" => post(&mut f, n, r, "Moved to private balance", conf, publ, amt_of(&r.checks)),
                "paid (confidential)" => post(&mut f, n, r, &format!("Payment to {}", r.party), pay, conf, -r.amount),
                "to own account (confidential)" => post(&mut f, n, r, "Moved to own account (bridge)", "Transfers between own accounts", conf, -r.amount),
                "received (confidential)" => post(&mut f, n, r, &format!("Payment from {}", r.party), conf, recv, r.amount),
                "confidential -> public" => post(&mut f, n, r, "Moved to public balance", publ, conf, amt_of(&r.checks)),
                "sent (public)" => post(&mut f, n, r, &format!("Payment to {}", r.party), pay, publ, -r.amount),
                "received (public)" => post(&mut f, n, r, &format!("Payment from {}", r.party), publ, recv, r.amount),
                _ => n -= 1,
            }
        }
        println!("journal written: {path} (debits {} = credits {})", units(dr, d), units(cr, d));
        if dr != cr { problems.push("journal does not balance".into()); }
    }

    println!();
    if problems.is_empty() {
        println!("TIES OUT: every amount read two ways where the chain allows, every movement matched to the plan, closing balances agree with the chain to the cent.");
    } else {
        println!("DOES NOT TIE OUT:");
        for p in &problems { println!("  {p}"); }
        std::process::exit(1);
    }
}
