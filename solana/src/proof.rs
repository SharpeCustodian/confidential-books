//! READING WITHOUT A KEY (spec/proof.md). The owner's read can leave a proof of what it opened, and whoever has the proof reads
//! the same from the network, holding nothing that decrypts.
//!
//! Token-2022 keeps a balance as an ElGamal ciphertext and adds and subtracts the transfers' own ciphertexts, so anyone can do
//! every step again on them, and must arrive at the very bytes the account holds: no step is missing, and none is another's.
//! What is encrypted to the account's key is then shown to be an amount, without the key, with Solana's own proof that a
//! ciphertext is of zero: the ciphertext, less the amount. One for each payment in the period (it is the network's amount), and
//! one for the balance before it and after it (so the steps between add up to what the account gained).
//!
//! A proof shows the amounts in it and nothing else: not another payment, and nothing of the key. It can show less
//! (spec/summary.md). Ciphertexts add up as their amounts do, so the period's payments can be added by anyone and only the sum
//! opened; and that a balance is at least some amount is shown by what is left above it: Solana's own proofs that a commitment is to
//! the same number as a ciphertext, and that the number in a commitment is none below zero.

use crate::chain::*;
use crate::keys::OwnerKeys;
use crate::owner::{opened, Read, Row};
use crate::steps::{joined, Public, Sent, Step, What};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use solana_zk_elgamal_proof_interface::proof_data::{BatchedRangeProofU64Data, CiphertextCommitmentEqualityProofData, ZeroCiphertextProofData};
use solana_zk_sdk::encryption::{elgamal::{ElGamalCiphertext as Ct, ElGamalKeypair, ElGamalPubkey}, pedersen::{Pedersen, PedersenOpening}};
use solana_zk_sdk::zk_elgamal_proof_program::{batched_range_proof::batched_range_proof_u64::build_batched_range_proof_u64_data,
    ciphertext_commitment_equality::build_ciphertext_commitment_equality_proof_data, zero_ciphertext::build_zero_ciphertext_proof_data, VerifyZkProof};
use std::collections::BTreeMap;

/// What a proof is made to show: every movement, or less (spec/summary.md). An amount is in the mint's smallest unit.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Shows { Movements, Totals, Balances, AtLeast(u64), NeverBelow(u64) }
impl Shows {
    pub fn of(asked: &Value, decimals: u32) -> Option<Shows> {
        Some(match asked.as_str() { Some("movements") => Shows::Movements, Some("totals") => Shows::Totals, Some("balances") => Shows::Balances,
            _ => match asked["at_least"].as_str() { Some(x) => Shows::AtLeast(smallest(x, decimals)?), None => Shows::NeverBelow(smallest(asked["never_below"].as_str()?, decimals)?) } })
    }
}
/// A decimal amount in the smallest unit; none where it has more decimals than the mint, or is too large.
fn smallest(text: &str, decimals: u32) -> Option<u64> {
    let (whole, part) = text.split_once('.').unwrap_or((text, ""));
    let part = part.trim_end_matches('0');
    (!whole.is_empty() && part.len() <= decimals as usize && (whole.to_string() + part).bytes().all(|b| b.is_ascii_digit())).then(|| format!("{whole}{part:0<w$}", w = decimals as usize).parse().ok())?
}

/// The account's encrypted balance after any of its steps: what waits (in two parts), and what is available.
struct Encrypted { lo: Ct, hi: Ct, available: Ct }

fn nothing() -> Ct { Ct::from_bytes(&[0; 64]).expect("the identity is a ciphertext") }

impl Encrypted {
    fn new() -> Self { Encrypted { lo: nothing(), hi: nothing(), available: nothing() } }
    fn total(&self) -> Ct { &self.available + &joined(&self.lo, &self.hi) }
    /// One step, as the program does it. None where the step's own amount could not be found.
    fn take(&mut self, what: &What, key: &ElGamalPubkey) -> Option<()> {
        match what {
            // a public amount is added encrypted with the opening 1, which keeps an emptied balance from being all zeros
            What::Deposit(a) => {
                let one = PedersenOpening::from_bytes(&std::array::from_fn::<u8, 32, _>(|i| (i == 0) as u8))?;
                self.lo = &self.lo + &key.encrypt_with(a & ((1 << LO_BITS) - 1), &one);
                self.hi = &self.hi + &key.encrypt_with(a >> LO_BITS, &one);
            }
            What::Withdraw { amount, .. } => self.available = self.available.subtract_amount(*amount),
            What::Applied { .. } => { self.available = self.total(); self.lo = nothing(); self.hi = nothing(); }
            What::Emptied => self.available = nothing(),
            What::Out { sent, .. } => { let s = sent.as_ref().ok()?; self.available = &self.available - &joined(&s.lo, &s.hi); }
            What::In { sent, .. } => {
                let s = sent.as_ref().ok()?;
                self.lo = &self.lo + &s.lo;
                self.hi = &self.hi + &s.hi;
                if let Some((lo, hi)) = &s.fee { self.lo = &self.lo - lo; self.hi = &self.hi - hi; }
            }
            What::Minted(_) | What::PublicOut { .. } | What::PublicIn { .. } => {}
        }
        Some(())
    }
    /// Whether this is what the account holds, to the byte.
    fn is(&self, ct: &[u8]) -> bool {
        [(&self.lo, PENDING_LO), (&self.hi, PENDING_HI), (&self.available, AVAILABLE)].iter().all(|(c, at)| ct.get(*at..*at + 64) == Some(&c.to_bytes()[..]))
    }
}

/// The encrypted balance after each number of steps, from none to all of them; or why they cannot be done again.
fn replay(p: &Public, key: &ElGamalPubkey) -> Result<Vec<Ct>, String> {
    let (mut e, mut out) = (Encrypted::new(), vec![nothing()]);
    for s in &p.steps {
        e.take(&s.what, key).ok_or_else(|| format!("the amount in {} could not be found", s.sig))?;
        out.push(e.total());
    }
    if !e.is(p.confidential().unwrap_or_default()) {
        return Err(format!("the {} steps of the account's history do not make the encrypted balance it holds: one is missing, or was made as this reader does not know", p.steps.len()));
    }
    Ok(out)
}

/// One of Solana's proofs as text, without the `known` bytes before it, which whoever checks it has from the network; and back.
fn text<T: bytemuck::Pod>(proof: &T, known: usize) -> String { B64.encode(&bytemuck::bytes_of(proof)[known..]) }
fn holds<T: bytemuck::Pod + VerifyZkProof>(known: &[&[u8]], said: &Value) -> bool {
    let Some(proof) = said.as_str().and_then(|t| B64.decode(t).ok()) else { return false };
    let all = [known.concat(), proof].concat();
    all.len() == size_of::<T>() && bytemuck::pod_read_unaligned::<T>(&all).verify_proof().is_ok()
}

const CT_AND_KEY: usize = 32 + 64;
/// That `c` encrypts `amount` to the key, shown without it.
fn show(key: &ElGamalKeypair, c: &Ct, amount: u64) -> Result<Value, String> {
    let proof = build_zero_ciphertext_proof_data(key, &c.subtract_amount(amount)).map_err(|_| "an amount could not be proven")?;
    Ok(json!({ "amount": amount.to_string(), "proof": text(&proof, CT_AND_KEY) }))
}
/// What a proof says `c` encrypts to `key`, where it shows it. Key and ciphertext are the network's: the proof brings neither.
/// A ciphertext of nothing at all shows itself.
fn shown(key: &[u8; 32], c: &Ct, said: &Value) -> Option<u64> {
    if c.to_bytes() == [0; 64] { return Some(0); }
    let amount = said["amount"].as_str()?.parse::<u64>().ok()?;
    holds::<ZeroCiphertextProofData>(&[key, &c.subtract_amount(amount).to_bytes()], &said["proof"]).then_some(amount)
}

/// Of a commitment in a range proof of one 64-bit number: the seven places left empty, and the lengths in bits.
const ALONE: ([u8; 32 * 7], [u8; 8]) = ([0; 32 * 7], [64, 0, 0, 0, 0, 0, 0, 0]);
/// That `c`, which encrypts `held` to the key, is of `least` or more: a commitment to what is above it, and that it is one. A
/// ciphertext of nothing at all shows itself, and takes no proof.
fn show_least(key: &ElGamalKeypair, c: &Ct, held: u64, least: u64) -> Result<Value, String> {
    let above = held.checked_sub(least).ok_or("the account held less")?;
    if c.to_bytes() == [0; 64] { return Ok(json!({})); }
    let opening = PedersenOpening::new_rand();
    let commitment = Pedersen::with(above, &opening);
    let same = build_ciphertext_commitment_equality_proof_data(key, &c.subtract_amount(least), &commitment, &opening, above).map_err(|_| "the balance could not be proven")?;
    let range = build_batched_range_proof_u64_data(vec![&commitment], vec![above], vec![64], vec![&opening]).map_err(|_| "the balance could not be proven")?;
    Ok(json!({ "commitment": B64.encode(commitment.to_bytes()), "same": text(&same, CT_AND_KEY + 32), "range": text(&range, 32 * 8 + 8) }))
}
/// Both numbers are below 2^64, so what is above `least` cannot have gone round the group's order.
fn at_least(key: &[u8; 32], c: &Ct, least: u64, said: &Value) -> bool {
    if c.to_bytes() == [0; 64] { return least == 0; }
    let Some(commitment) = said["commitment"].as_str().and_then(|t| B64.decode(t).ok()).filter(|c| c.len() == 32) else { return false };
    holds::<CiphertextCommitmentEqualityProofData>(&[key, &c.subtract_amount(least).to_bytes(), &commitment], &said["same"])
        && holds::<BatchedRangeProofU64Data>(&[&commitment, &ALONE.0, &ALONE.1], &said["range"])
}

fn sent(what: &What) -> Option<&Result<Sent, String>> { match what { What::Out { sent, .. } | What::In { sent, .. } => Some(sent), _ => None } }
fn key_of(p: &Public) -> Option<[u8; 32]> { p.confidential()?.get(ELGAMAL_PUBKEY..ELGAMAL_PUBKEY + 32)?.try_into().ok() }
/// Where a balance can be at its lowest: before the period's first step, and after each that took money out. What comes in is never
/// less than nothing (the network has it proven), so after it the balance is no lower than before.
fn lows(steps: &[Step], span: (usize, usize)) -> Vec<usize> {
    std::iter::once(span.0).chain((span.0..span.1).filter(|i| matches!(steps[*i].what, What::Out { .. } | What::Withdraw { .. } | What::Emptied)).map(|i| i + 1)).collect()
}
/// The period's payments added up, encrypted: those of each kind apart.
fn sums(steps: &[Step]) -> Result<BTreeMap<&'static str, Ct>, String> {
    let mut out = BTreeMap::new();
    for s in steps {
        let (Some(c), Some((kind, _))) = (sent(&s.what), s.what.kind().and_then(|k| k.spec())) else { continue };
        let c = c.as_ref().map_err(Clone::clone)?.moved();
        out.entry(kind).and_modify(|x: &mut Ct| *x = &*x + &c).or_insert(c);
    }
    Ok(out)
}

/// What the proof shows of the steps from `span.0` up to `span.1`; or why it cannot be.
pub fn make(p: &Public, keys: &OwnerKeys, span: (usize, usize), shows: Shows) -> Result<Value, String> {
    let (key, held) = (&keys.elgamal, replay(p, keys.elgamal.pubkey())?);
    // what each step moved, and what the account held before it: too large to decrypt in one piece, but the sum of what was opened
    let (mut moved, mut had) = (Vec::new(), vec![0i128]);
    for s in &p.steps {
        let amount = match &s.what {
            What::Deposit(a) => *a as i128,
            What::Withdraw { amount, .. } => -(*amount as i128),
            w => match sent(w) { Some(c) => opened(c, keys).map_err(|why| format!("{}: {why}", s.sig))? as i128 * if matches!(w, What::Out { .. }) { -1 } else { 1 }, None => 0 },
        };
        moved.push(amount);
        had.push(had[had.len() - 1] + amount);
    }
    let before = |i: usize| u64::try_from(had[i]).map_err(|_| "the steps make a balance below nothing".to_string());
    let balance = |i: usize| if held[i].to_bytes() == [0; 64] { Ok(json!({ "amount": "0" })) } else { show(key, &held[i], before(i)?) };
    if let Shows::AtLeast(x) = shows { return Ok(json!({ "least": show_least(key, &held[span.1], before(span.1)?, x)? })); }
    if let Shows::NeverBelow(x) = shows { return Ok(json!({ "lows": lows(&p.steps, span).into_iter().map(|i| show_least(key, &held[i], before(i)?, x)).collect::<Result<Vec<_>, String>>()? })); }
    let (steps, mut proof) = (&p.steps[span.0..span.1], json!({ "opening": balance(span.0)?, "closing": balance(span.1)? }));
    if shows == Shows::Movements {
        proof["payments"] = steps.iter().zip(&moved[span.0..]).filter_map(|(s, m)| Some((s, sent(&s.what)?.as_ref().ok()?, m))).map(|(s, c, m)| {
            let mut one = show(key, &c.moved(), m.unsigned_abs() as u64)?;
            one["transaction"] = json!(s.sig);
            Ok(one)
        }).collect::<Result<Vec<_>, String>>()?.into();
    }
    if shows == Shows::Totals {
        proof["totals"] = sums(steps)?.iter().map(|(kind, c)| {
            let total: i128 = steps.iter().zip(&moved[span.0..]).filter(|(s, _)| s.what.kind().and_then(|k| k.spec()).is_some_and(|k| k.0 == *kind)).map(|(_, m)| m).sum();
            Ok((kind.to_string(), show(key, c, total.unsigned_abs() as u64)?))
        }).collect::<Result<serde_json::Map<_, _>, String>>()?.into();
    }
    Ok(proof)
}

/// The payments of an auditor's read, proven: each by the ciphertext the auditor was sent, which is its name in the proof.
pub fn make_audited(key: &ElGamalKeypair, rows: &[&Row]) -> Result<Value, String> {
    let mut payments = serde_json::Map::new();
    for r in rows {
        let (Some(c), Some(Ok(amount))) = (&r.sealed, r.reads.first().map(|x| &x.value)) else { continue };
        payments.insert(B64.encode(c.to_bytes()), show(key, c, amount.unsigned_abs() as u64)?);
    }
    Ok(json!({ "auditor": B64.encode(crate::keys::pubkey(key)), "payments": payments }))
}
/// The auditor's public key a proof is of. Whether it was the mint's auditor's, the mint's history says.
pub fn audited_by(proof: &Value) -> Res<[u8; 32]> {
    proof["auditor"].as_str().and_then(|t| B64.decode(t).ok()).and_then(|b| b.try_into().ok()).ok_or_else(|| refusal("material-refused", "the proof is not one: it names no auditor's public key"))
}
/// What a payment sent to that auditor comes to, where the proof shows it.
pub fn audited(proof: &Value, key: &[u8; 32], c: &Ct) -> Result<u64, String> {
    let said = proof["payments"].get(B64.encode(c.to_bytes())).ok_or("the proof says nothing of this payment")?;
    shown(key, c, said).ok_or_else(|| "the proof does not show the amount it says".into())
}

/// The network's own steps done again on the encrypted balance, and the key they are encrypted to. Fails where they do not make what
/// the account holds: no proof can stand on that.
fn again(p: &Public) -> Res<([u8; 32], Vec<Ct>)> {
    let key = key_of(p).ok_or_else(|| refusal("request-invalid", "the account has no confidential balance"))?;
    let point = ElGamalPubkey::try_from(&key[..]).map_err(|_| refusal("endpoint-failed", "the account's ElGamal key is not one"))?;
    Ok((key, replay(p, &point).map_err(|why| refusal("endpoint-failed", why))?))
}

/// What a proof shows that is less than every movement: each part only where it shows it.
#[derive(Default)]
pub struct Less { pub opening: Option<i128>, pub closing: Option<i128>, pub totals: Vec<Total>, pub at_least: bool, pub never_below: bool }
/// All the movements of one kind in the period: how many, which anyone can count, and what they come to.
pub struct Total { pub movement: &'static str, pub count: usize, pub amount: Option<i128> }

pub fn less(p: &Public, proof: &Value, span: (usize, usize), shows: Shows) -> Res<Less> {
    let (key, held) = again(p)?;
    if let Shows::AtLeast(x) = shows { return Ok(Less { at_least: at_least(&key, &held[span.1], x, &proof["least"]), ..Less::default() }); }
    if let Shows::NeverBelow(x) = shows {
        // every one of them, where the network's own steps say they are
        let (lows, said) = (lows(&p.steps, span), proof["lows"].as_array().map(Vec::as_slice).unwrap_or_default());
        return Ok(Less { never_below: lows.len() == said.len() && lows.iter().zip(said).all(|(i, v)| at_least(&key, &held[*i], x, v)), ..Less::default() });
    }
    let balance = |i: usize, which: &str| shown(&key, &held[i], &proof[which]).map(|a| a as i128);
    let mut out = Less { opening: balance(span.0, "opening"), closing: balance(span.1, "closing"), ..Less::default() };
    if shows != Shows::Totals { return Ok(out); }
    let steps = &p.steps[span.0..span.1];
    let private = sums(steps).map_err(|why| refusal("endpoint-failed", why))?;
    let mut kinds: BTreeMap<&'static str, (usize, i128)> = BTreeMap::new();
    for s in steps {
        let Some((kind, _)) = s.what.kind().and_then(|k| k.spec()) else { continue };
        let (n, public) = kinds.entry(kind).or_default();
        *n += 1;
        *public += match &s.what { What::Deposit(a) => *a as i128, What::Withdraw { amount, .. } => -(*amount as i128), _ => 0 };
    }
    for (movement, (count, public)) in kinds {
        let sign = if matches!(movement, "paid" | "to own account") { -1 } else { 1 };
        let amount = match private.get(movement) { Some(c) => shown(&key, c, &proof["totals"][movement]).map(|a| a as i128 * sign), None => Some(public) };
        out.totals.push(Total { movement, count, amount });
    }
    Ok(out)
}

/// What a proof reads: the movements of the steps from `span.0` to `span.1`, and the balances before and after them.
pub struct Proven { pub rows: Vec<Row>, pub opening: Option<i128>, pub closing: Option<i128> }

/// Read the steps by a proof.
pub fn read(p: &Public, proof: &Value, span: (usize, usize)) -> Res<Proven> {
    let (key, held) = again(p)?;
    let balance = |i: usize, which: &str| shown(&key, &held[i], &proof[which]).map(|a| a as i128);
    let (opening, closing) = (balance(span.0, "opening"), balance(span.1, "closing"));
    let mut said: Vec<&Value> = proof["payments"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
    let mut rows = Vec::new();
    for Step { time, slot, sig, what, reference, public } in &p.steps[span.0..span.1] {
        let Some(kind) = what.kind() else { continue };
        let (party, reads) = match what {
            What::Deposit(a) => (String::new(), Read::deposit(*a, *public)),
            What::Withdraw { amount, .. } => (String::new(), Read::withdrawal(*amount, *public)),
            What::Out { to: party, sent, .. } | What::In { from: party, sent, .. } => {
                let out = matches!(what, What::Out { .. });
                // the proof's next payment in this transaction
                let here = said.iter().position(|v| v["transaction"].as_str() == Some(sig)).map(|i| said.remove(i));
                let value = match (sent, here) {
                    (Err(why), _) => Err(why.clone()),
                    (_, None) => Err("the proof says nothing of this payment".into()),
                    (Ok(s), _) if s.key != key => Err("the payment is encrypted to another key".into()),
                    (Ok(s), Some(v)) => shown(&key, &s.moved(), v).map(|a| if out { -(a as i128) } else { a as i128 }).ok_or_else(|| "the proof does not show the amount it says".into()),
                };
                (party.clone(), vec![Read { what: "proven amount", how: "the transfer's own ciphertext, shown without the key to be of this amount", value }])
            }
            _ => continue,
        };
        let amount = reads[0].value.as_ref().copied().unwrap_or(0);
        rows.push(Row { time: *time, slot: *slot, sig: sig.clone(), kind, party, amount, confidential: None, reads, reference: reference.clone(), unconfirmed: None, sealed: None });
    }
    // the payments against the balances: both proven, each on its own
    let sum = rows.iter().try_fold(0i128, |s, r| r.reads[0].value.as_ref().ok().map(|v| s + v));
    let mut running = opening;
    for r in &mut rows {
        running = running.filter(|_| r.reads[0].value.is_ok()).map(|b| b + r.amount);
        r.confidential = running;
        if r.reads.len() > 1 || r.reads[0].value.is_err() { continue; }
        match (opening, closing, sum) {
            (Some(o), Some(c), Some(s)) if o + s == c => r.reads.push(Read { what: "proven balances", how: "the account's encrypted balance before the period and after it, each shown without the key, differ by the period's movements", value: Ok(r.amount) }),
            (Some(_), Some(_), Some(_)) => r.unconfirmed = Some("the proven balances do not differ by the proven movements".into()),
            _ => {}
        }
    }
    Ok(Proven { rows, opening, closing })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> (ElGamalKeypair, [u8; 32]) { let k = ElGamalKeypair::new_rand(); let p = k.pubkey().into(); (k, p) }

    #[test]
    fn an_amount_is_shown_and_no_other() {
        let ((k, p), (_, other)) = (account(), account());
        let c = k.pubkey().encrypt(700u64);
        let said = show(&k, &c, 700).unwrap();
        assert_eq!(shown(&p, &c, &said), Some(700));
        assert_eq!(shown(&other, &c, &said), None);
        assert_eq!(shown(&p, &k.pubkey().encrypt(700u64), &said), None, "nor the same amount encrypted again");
        for amount in ["701", "-700", "", "18446744073709552316"] { assert_eq!(shown(&p, &c, &json!({ "amount": amount, "proof": said["proof"] })), None, "{amount}"); }
        assert_eq!(shown(&p, &c, &json!({ "amount": "701", "proof": show(&k, &c, 701).map(|v| v["proof"].clone()).unwrap_or_default() })), None, "a proof made of a false amount shows nothing");
    }

    #[test]
    fn a_sum_is_shown_without_its_parts() {
        let (k, p) = account();
        let (a, b) = (k.pubkey().encrypt(300u64), k.pubkey().encrypt(45u64));
        let said = show(&k, &(&a + &b), 345).unwrap();
        assert_eq!(shown(&p, &(&a + &b), &said), Some(345));
        assert_eq!((shown(&p, &a, &said), shown(&p, &b, &said)), (None, None));
    }

    #[test]
    fn at_least_is_shown_up_to_what_was_held_and_not_past_it() {
        let ((k, p), (_, other)) = (account(), account());
        let c = k.pubkey().encrypt(700u64);
        for least in [0, 1, 699, 700] {
            let said = show_least(&k, &c, 700, least).unwrap();
            assert!(at_least(&p, &c, least, &said), "{least}");
            for (what, key, c, x) in [("a higher line", &p, &c, least + 1), ("a lower one", &p, &c, least.wrapping_sub(1)), ("another account", &other, &c, least), ("another balance", &p, &k.pubkey().encrypt(700u64), least)] {
                assert!(!at_least(key, c, x, &said), "{what}, of {least}");
            }
        }
        assert!(show_least(&k, &c, 700, 701).is_err());
        assert!(show_least(&k, &c, 900, 800).is_err(), "nor by saying that more was held");
        // the difference taken round the group's order is a number, and no balance: its range cannot be shown
        let (opening, said) = (PedersenOpening::new_rand(), show_least(&k, &c, 700, 700).unwrap());
        let under = Pedersen::with(0u64, &opening) - Pedersen::with(1u64, &PedersenOpening::default());
        assert!(!at_least(&p, &c, 701, &json!({ "commitment": B64.encode(under.to_bytes()), "same": said["same"], "range": said["range"] })));
        for part in ["commitment", "same", "range"] {
            let mut changed = said.clone();
            let mut bytes = B64.decode(said[part].as_str().unwrap()).unwrap();
            let at = bytes.len() / 2;
            bytes[at] ^= 1;
            changed[part] = json!(B64.encode(bytes));
            assert!(!at_least(&p, &c, 700, &changed), "{part} changed");
            changed[part] = json!("");
            assert!(!at_least(&p, &c, 700, &changed), "{part} left out");
        }
        assert!(!at_least(&p, &c, 700, &Value::Null));
    }

    /// A month of an account: 500 deposited; 300, then 150 withdrawn; 400 deposited. What it held is there for anyone to add up, encrypted.
    fn month(k: &ElGamalKeypair) -> Public {
        let step = |what| Step { time: 0, slot: 0, sig: String::new(), what, reference: None, public: None };
        let steps = vec![step(What::Deposit(500)), step(What::Applied { now: vec![] }), step(What::Withdraw { amount: 300, left: vec![] }), step(What::Withdraw { amount: 150, left: vec![] }), step(What::Deposit(400))];
        let mut e = Encrypted::new();
        for s in &steps { e.take(&s.what, k.pubkey()).unwrap(); }
        // the account as the network keeps it: its confidential extension, with the key and the three balances in their places
        let mut ext = vec![0u8; AVAILABLE + 64 + 200];
        let key: [u8; 32] = k.pubkey().into();
        ext[ELGAMAL_PUBKEY..ELGAMAL_PUBKEY + 32].copy_from_slice(&key);
        for (c, at) in [(&e.lo, PENDING_LO), (&e.hi, PENDING_HI), (&e.available, AVAILABLE)] { ext[at..at + 64].copy_from_slice(&c.to_bytes()); }
        let raw = [&[0u8; 165][..], &[2], &EXT_CT_ACCOUNT.to_le_bytes(), &(ext.len() as u16).to_le_bytes(), &ext].concat();
        Public { slot: 0, raw, mint: String::new(), owner: String::new(), steps }
    }

    #[test]
    fn never_below_is_the_least_that_was_ever_held() {
        let k = ElGamalKeypair::new_rand();
        let p = month(&k);
        let keys = OwnerKeys { elgamal: k, aes: solana_zk_sdk::encryption::auth_encryption::AeKey::new_rand() };
        let shown = |span, x, proof: &Value| less(&p, proof, span, Shows::NeverBelow(x)).unwrap_or_else(|e| panic!("{}", e.message)).never_below;
        // after the first deposit the account went down to 50 and back up to 450
        let span = (2, 5);
        let proof = make(&p, &keys, span, Shows::NeverBelow(50)).unwrap();
        assert_eq!(proof["lows"].as_array().unwrap().len(), 3, "before the first of them, and after each withdrawal");
        assert!(shown(span, 50, &proof));
        assert!(!shown(span, 51, &proof));
        assert!(make(&p, &keys, span, Shows::NeverBelow(51)).is_err());
        assert!(make(&p, &keys, span, Shows::AtLeast(450)).is_ok(), "though at the end it held 450");
        // before the first deposit there was nothing, which is never below nothing, and below anything else
        let whole = make(&p, &keys, (0, 5), Shows::NeverBelow(0)).unwrap();
        assert!(shown((0, 5), 0, &whole) && !shown((0, 5), 1, &whole));
        assert!(make(&p, &keys, (0, 5), Shows::NeverBelow(1)).is_err());
        // a holder who leaves the low moment out, or shows another in its place
        let one = |i: usize| proof["lows"][i].clone();
        for (what, lows) in [("left out", json!([one(0), one(1)])), ("shown by another", json!([one(0), one(1), one(1)])), ("in another order", json!([one(0), one(2), one(1)])), ("one too many", json!([one(0), one(1), one(2), one(2)])), ("none", json!([]))] {
            assert!(!shown(span, 50, &json!({ "lows": lows })), "{what}");
        }
        assert!(!shown((3, 5), 50, &proof), "another period's");
        assert!(!shown(span, 50, &json!({ "least": one(0) })));
    }

    #[test]
    fn amounts_are_read_as_decimals() {
        for (text, raw) in [("5", Some(5_000_000)), ("5.5", Some(5_500_000)), ("0.000001", Some(1)), ("1.2500000", Some(1_250_000)), ("0", Some(0)),
            ("0.0000001", None), ("", None), (".5", None), ("-5", None), ("+5", None), ("1e3", None), ("5.", Some(5_000_000)), ("18446744073710", None)] {
            assert_eq!(smallest(text, 6), raw, "{text}");
        }
        assert_eq!(Shows::of(&json!({ "at_least": "2.5" }), 1), Some(Shows::AtLeast(25)));
        assert_eq!(Shows::of(&json!({ "never_below": "2.5" }), 1), Some(Shows::NeverBelow(25)));
        for v in [json!("everything"), json!({}), json!(null), json!({ "never_below": "2.55" }), json!({ "at_least": "x", "never_below": "1" })] { assert_eq!(Shows::of(&v, 1), None, "{v}"); }
    }
}
