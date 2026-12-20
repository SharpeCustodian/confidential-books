//! What a stranger can do to an account without its owner: instructions on the stranger's own account that name the other one after
//! their own accounts, where Token-2022 looks for a multisig's signers and otherwise at nothing; and a payment whose proof account
//! is closed and used again for another proof.
//!   stranger name <rpc url> <mint> <stranger's keypair> <stranger's account> <the account named> <public amount to deposit, smallest unit>
//!   stranger fail <rpc url> <mint> <payer's keypair> <payer's account> <recipient's account> <more than it holds, smallest unit>    a payment
//!     that fails on the network, and costs its fee
//!   stranger reuse <rpc url> <mint> <payer's keypair> <payer's account> <recipient's account> <amount paid> <amount of the later proof>

use solana_client::{nonblocking::rpc_client::RpcClient, rpc_config::RpcSendTransactionConfig};
use solana_commitment_config::CommitmentConfig;
use solana_sdk::{instruction::{AccountMeta, Instruction}, pubkey::Pubkey, signature::{read_keypair_file, Keypair, Signer}, transaction::Transaction};
use solana_zk_elgamal_proof_interface::{instruction::{close_context_state, ContextStateInfo}, proof_data::{BatchedRangeProofContext, BatchedRangeProofU128Data}};
use solana_zk_sdk::encryption::{derivation::derive_confidential_keys, elgamal::ElGamalPubkey};
use spl_token_2022_interface::extension::{confidential_transfer::{ConfidentialTransferAccount, ConfidentialTransferMint}, BaseStateWithExtensions};
use spl_token_client::{client::{ProgramRpcClient, ProgramRpcClientSendTransaction}, token::{ProofAccountWithCiphertext, Token}, zk_proofs::confidential_transfer::TransferAccountInfo};
use std::{error::Error, str::FromStr, sync::Arc};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let [what, url, mint, wallet, from, to, x, rest @ ..] = a.as_slice() else { return Err("see the source".into()) };
    let (mint, from, to, x) = (Pubkey::from_str(mint)?, Pubkey::from_str(from)?, Pubkey::from_str(to)?, x.parse::<u64>()?);
    let owner = Arc::new(read_keypair_file(wallet)?);
    let me = owner.pubkey();
    let rpc = Arc::new(RpcClient::new_with_commitment(url.clone(), CommitmentConfig::confirmed()));
    let send = |ixs: Vec<Instruction>| { let (rpc, owner) = (rpc.clone(), owner.clone()); async move {
        let tx = Transaction::new_signed_with_payer(&ixs, Some(&owner.pubkey()), &[owner.as_ref()], rpc.get_latest_blockhash().await?);
        rpc.send_and_confirm_transaction(&tx).await
    } };
    let token_2022 = spl_token_2022_interface::id();
    if what == "name" {
        let deposit = Instruction { program_id: token_2022, data: [&[27, 5][..], &x.to_le_bytes(), &[6]].concat(),
            accounts: vec![AccountMeta::new(from, false), AccountMeta::new_readonly(mint, false), AccountMeta::new_readonly(me, true), AccountMeta::new_readonly(to, false)] };
        println!("deposit {}", send(vec![deposit]).await?);
        let apply = Instruction { program_id: token_2022, data: [&[27, 8][..], &1u64.to_le_bytes(), &[7; 36]].concat(),
            accounts: vec![AccountMeta::new(from, false), AccountMeta::new_readonly(me, true), AccountMeta::new_readonly(to, false)] };
        println!("apply {}", send(vec![apply]).await?);
        return Ok(());
    }
    if what == "fail" {
        let pay = Instruction { program_id: token_2022, data: [&[12][..], &x.to_le_bytes(), &[6]].concat(),
            accounts: vec![AccountMeta::new(from, false), AccountMeta::new_readonly(mint, false), AccountMeta::new(to, false), AccountMeta::new_readonly(me, true)] };
        let tx = Transaction::new_signed_with_payer(&[pay], Some(&me), &[owner.as_ref()], rpc.get_latest_blockhash().await?);
        let sent = rpc.send_transaction_with_config(&tx, RpcSendTransactionConfig { skip_preflight: true, ..Default::default() }).await?;
        while rpc.get_signature_status(&sent).await?.is_none() { tokio::time::sleep(std::time::Duration::from_millis(400)).await; }
        return if rpc.get_signature_status(&sent).await?.is_some_and(|s| s.is_err()) { println!("failed, as it should: {sent}"); Ok(()) } else { Err("it did not fail".into()) };
    }
    let token = Token::new(Arc::new(ProgramRpcClient::new(rpc.clone(), ProgramRpcClientSendTransaction)), &token_2022, &mint, None, owner.clone());
    let (elgamal, aes) = derive_confidential_keys(owner.as_ref(), b"")?;
    let recipient: ElGamalPubkey = token.get_account_info(&to).await?.get_extension::<ConfidentialTransferAccount>()?.elgamal_pubkey.try_into()?;
    let auditor = Option::<solana_zk_sdk_pod::encryption::elgamal::PodElGamalPubkey>::from(token.get_mint_info().await?.get_extension::<ConfidentialTransferMint>()?.auditor_elgamal_pubkey)
        .map(ElGamalPubkey::try_from).transpose()?;
    let info = || async { Ok::<_, Box<dyn Error>>(TransferAccountInfo::new(token.get_account_info(&from).await?.get_extension::<ConfidentialTransferAccount>()?)) };
    let proofs = info().await?.generate_split_transfer_proof_data(x, &elgamal, &aes, &recipient, auditor.as_ref())?;
    let [equality, validity, range, record] = std::array::from_fn(|_| Keypair::new());
    token.confidential_transfer_create_context_state_account(&equality.pubkey(), &me, &proofs.equality_proof_data, &[&equality]).await?;
    token.confidential_transfer_create_context_state_account(&validity.pubkey(), &me, &proofs.ciphertext_validity_proof_data_with_ciphertext.proof_data, &[&validity]).await?;
    token.confidential_transfer_create_record_account(&record.pubkey(), &me, &proofs.range_proof_data, &record, &owner).await?;
    token.confidential_transfer_create_context_state_account_from_record::<_, BatchedRangeProofU128Data, BatchedRangeProofContext>(&range.pubkey(), &me, &record.pubkey(), &[&range]).await?;
    let ciphertexts = ProofAccountWithCiphertext { context_state_account: validity.pubkey(), ciphertext_lo: proofs.ciphertext_validity_proof_data_with_ciphertext.ciphertext_lo,
        ciphertext_hi: proofs.ciphertext_validity_proof_data_with_ciphertext.ciphertext_hi };
    token.confidential_transfer_transfer(&from, &to, &me, Some(&equality.pubkey()), Some(&ciphertexts), Some(&range.pubkey()), x, Some(info().await?), &elgamal, &aes, &recipient, auditor.as_ref(), &[&owner]).await?;
    // the proof's account closed, and made again at the same address with the proof of another amount
    println!("close {}", send(vec![close_context_state(ContextStateInfo { context_state_account: &validity.pubkey(), context_state_authority: &me }, &me)]).await?);
    let later = info().await?.generate_split_transfer_proof_data(rest[0].parse()?, &elgamal, &aes, &recipient, auditor.as_ref())?;
    token.confidential_transfer_create_context_state_account(&validity.pubkey(), &me, &later.ciphertext_validity_proof_data_with_ciphertext.proof_data, &[&validity]).await?;
    println!("paid {x}; its proof's account now holds the proof of {}", rest[0]);
    Ok(())
}
