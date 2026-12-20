//! Books for Solana Token-2022 confidential transfers, read with the owner's decryption keys or the mint's auditor key.
//!
//!     cbooks-solana adapter                                         the adapter (spec/adapter.md): a request in, books out
//!     cbooks-solana export-keys <wallet keypair> <keys file>        the owner's two decryption keys, from the wallet
//!     cbooks-solana auditor-key <keys file>                         a new auditor key; prints its public half
//!
//! Reads the chain and nothing else, with keys that can decrypt and never sign (keys.rs); nothing leaves the machine.
//! What anyone can fetch of an account: steps.rs; how the owner reads each amount twice: owner.rs; how it is read again without
//! a key: proof.rs; what the auditor reads: auditor.rs; a mint's history, and keeping it: mint.rs; a wallet's SOL: wallet.rs.

mod adapter;
mod auditor;
mod chain;
mod keys;
mod mint;
mod owner;
mod proof;
mod steps;
mod wallet;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let done = |r: Result<bool, String>| std::process::exit(match r { Ok(true) => 0, Ok(false) => 1, Err(e) => { println!("NOT READ: {e}"); 1 } });
    match a.get(1).map(String::as_str) {
        Some("adapter") => std::process::exit(adapter::run()),
        Some("export-keys") if a.len() == 4 => done(keys::export(&a[2], &a[3]).map(|_| { println!("wrote {} (decryption only: it cannot sign or spend)", a[3]); true })),
        Some("auditor-key") if a.len() == 3 => done(keys::new_auditor(&a[2]).map(|public| { println!("{public}"); true })),
        _ => done(Err("usage: see the top of src/main.rs, or README.md".into())),
    }
}
