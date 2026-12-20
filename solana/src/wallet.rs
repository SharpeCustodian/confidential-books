//! A wallet's SOL: every transaction that changed it, failed ones too, as those cost their fee all the same. Anyone can read it.
//!
//! The network gives an account's SOL before and after each transaction, and what it holds now. Each change must begin where the one
//! before it ended, and the last must leave what is there, so that a transaction missing from the list shows. No more is read for it than
//! from the period's beginning to now, however old the wallet is.

use crate::chain::*;

/// One transaction's change to a wallet's SOL, in lamports: what it paid for the transaction, and what it gained or lost besides, to or from
/// `party` where one other account alone gained or lost as much.
pub struct Change { pub time: i64, pub slot: u64, pub sig: String, pub before: i128, pub after: i128, pub fee: i128, pub party: Option<String> }
impl Change {
    fn of(tx: &Tx, sig: &str, wallet: &str) -> Option<Change> {
        let (before, after) = tx.lamports(wallet)?;
        let fee = if tx.payer == wallet { tx.fee as i128 } else { 0 };
        let moved = after - before + fee;
        let mut other = tx.gains().filter(|(a, gained)| *a != wallet && *gained == -moved).map(|(a, _)| a.to_string());
        let party = other.next().filter(|_| moved != 0 && other.next().is_none());
        Some(Change { time: tx.time, slot: tx.slot, sig: sig.into(), before, after, fee, party }).filter(|c| c.fee != 0 || c.moved() != 0)
    }
    pub fn moved(&self) -> i128 { self.after - self.before + self.fee }
}

/// The changes since a time, in the order they happened; what the wallet holds at `slot`; and where the changes do not lead to that, why.
pub struct Wallet { pub slot: u64, pub held: i128, pub changes: Vec<Change>, pub broken: Option<String> }

pub fn read(url: &str, wallet: &str, from: i64) -> Res<Wallet> {
    let (slot, held) = sol_of(url, wallet)?;
    let listed = signatures_since(url, wallet, from, slot)?;
    let changes = in_order(Tx::fetch_all(url, &listed)?.iter().zip(&listed).filter_map(|(tx, (sig, _))| Change::of(tx, sig, wallet)).collect());
    let broken = broken(&changes, held);
    Ok(Wallet { slot, held, changes, broken })
}

/// The list is by slot, and within one an endpoint need not keep the order: there each goes where the one before it ended.
fn in_order(all: Vec<Change>) -> Vec<Change> {
    let mut out: Vec<Change> = Vec::with_capacity(all.len());
    let mut rest = all.into_iter().peekable();
    while let Some(first) = rest.next() {
        let mut here = vec![first];
        while let Some(c) = rest.next_if(|c| c.slot == here[0].slot) { here.push(c); }
        while !here.is_empty() {
            let next = match out.last() {
                Some(last) => here.iter().position(|c| c.before == last.after),
                None => here.iter().enumerate().position(|(i, c)| !here.iter().enumerate().any(|(j, x)| j != i && x.after == c.before)),
            };
            out.push(here.remove(next.unwrap_or(0)));
        }
    }
    out
}
fn broken(changes: &[Change], held: i128) -> Option<String> {
    let sol = |l: i128| units(l, SOL);
    changes.windows(2).find(|w| w[1].before != w[0].after).map(|w| format!("the wallet held {} SOL before {}, and {} had left it {}: something between them is not shown", sol(w[1].before), w[1].sig, w[0].sig, sol(w[0].after)))
        .or_else(|| changes.last().filter(|c| c.after != held).map(|c| format!("{} left the wallet {} SOL, and it holds {}: something since is not shown", c.sig, sol(c.after), sol(held))))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn change(slot: u64, before: i128, after: i128) -> Change { Change { time: slot as i64, slot, sig: format!("{before}-{after}"), before, after, fee: 0, party: None } }
    #[test]
    fn several_in_one_slot_go_one_after_the_other() {
        let order = |all: Vec<Change>| in_order(all).iter().map(|c| c.sig.clone()).collect::<Vec<_>>().join(" ");
        assert_eq!(order(vec![change(1, 10, 7), change(2, 5, 9), change(2, 7, 5), change(3, 9, 8)]), "10-7 7-5 5-9 9-8");
        assert_eq!(order(vec![change(2, 5, 9), change(2, 7, 5), change(2, 9, 1)]), "7-5 5-9 9-1", "where nothing is before them");
        assert_eq!(order(vec![change(1, 1, 2), change(2, 8, 9), change(2, 4, 5)]), "1-2 8-9 4-5", "what fits nowhere stays as it came");
    }
    #[test]
    fn a_change_that_is_missing_shows() {
        let whole = || vec![change(1, 10, 7), change(2, 7, 5)];
        assert_eq!(broken(&whole(), 5), None);
        assert_eq!(broken(&[], 5), None);
        assert!(broken(&whole(), 6).unwrap().contains("something since is not shown"));
        assert!(broken(&[change(1, 10, 7), change(2, 6, 5)], 5).unwrap().contains("something between them is not shown"));
    }
}
