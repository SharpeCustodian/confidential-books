//! One confidential payment with a memo right before the transfer, in the same transaction, as a wallet that can add one makes
//! it. The steps are spl-token 5.7's (its `transfer --confidential`), whose own `--with-memo` puts the memo on the first
//! transaction it sends, a proof's, and then refuses.
//!   pay-with-memo <rpc url> <mint> <sender's keypair> <sender's account> <recipient's account> <amount, in the smallest unit> <memo>

use solana_client::nonblocking::rpc_client::RpcClient;
use solana_commitment_config::CommitmentConfig;
use solana_sdk::{pubkey::Pubkey, signature::{read_keypair_file, Keypair, Signer}};
use solana_zk_elgamal_proof_interface::proof_data::{BatchedRangeProofContext, BatchedRangeProofU128Data};
use solana_zk_sdk::encryption::{derivation::derive_confidential_keys, elgamal::ElGamalPubkey};
use spl_token_2022_interface::extension::{confidential_transfer::{ConfidentialTransferAccount, ConfidentialTransferMint}, BaseStateWithExtensions};
use spl_token_client::{client::{ProgramRpcClient, ProgramRpcClientSendTransaction}, token::{ProofAccountWithCiphertext, Token}, zk_proofs::confidential_transfer::TransferAccountInfo};
use std::{error::Error, str::FromStr, sync::Arc};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let [url, mint, wallet, from, to, amount, memo] = a.as_slice() else { return Err("seven arguments: see the source".into()) };
    let (mint, from, to, amount) = (Pubkey::from_str(mint)?, Pubkey::from_str(from)?, Pubkey::from_str(to)?, amount.parse::<u64>()?);
    let owner = Arc::new(read_keypair_file(wallet)?);
    let me = owner.pubkey();
    let rpc = Arc::new(RpcClient::new_with_commitment(url.clone(), CommitmentConfig::confirmed()));
    let token = Token::new(Arc::new(ProgramRpcClient::new(rpc, ProgramRpcClientSendTransaction)), &spl_token_2022_interface::id(), &mint, None, owner.clone());

    let (elgamal, aes) = derive_confidential_keys(owner.as_ref(), b"")?;
    let recipient: ElGamalPubkey = token.get_account_info(&to).await?.get_extension::<ConfidentialTransferAccount>()?.elgamal_pubkey.try_into()?;
    let auditor = Option::<solana_zk_sdk_pod::encryption::elgamal::PodElGamalPubkey>::from(token.get_mint_info().await?.get_extension::<ConfidentialTransferMint>()?.auditor_elgamal_pubkey)
        .map(ElGamalPubkey::try_from).transpose()?;
    let info = TransferAccountInfo::new(token.get_account_info(&from).await?.get_extension::<ConfidentialTransferAccount>()?);
    let proofs = info.generate_split_transfer_proof_data(amount, &elgamal, &aes, &recipient, auditor.as_ref())?;

    // the proofs first, each in an account of its own; the range proof is too large for one transaction, and goes by a record
    let [equality, validity, range, record] = std::array::from_fn(|_| Keypair::new());
    token.confidential_transfer_create_context_state_account(&equality.pubkey(), &me, &proofs.equality_proof_data, &[&equality]).await?;
    token.confidential_transfer_create_context_state_account(&validity.pubkey(), &me, &proofs.ciphertext_validity_proof_data_with_ciphertext.proof_data, &[&validity]).await?;
    token.confidential_transfer_create_record_account(&record.pubkey(), &me, &proofs.range_proof_data, &record, &owner).await?;
    token.confidential_transfer_create_context_state_account_from_record::<_, BatchedRangeProofU128Data, BatchedRangeProofContext>(&range.pubkey(), &me, &record.pubkey(), &[&range]).await?;

    // then the payment, and the memo with it
    let ciphertexts = ProofAccountWithCiphertext { context_state_account: validity.pubkey(), ciphertext_lo: proofs.ciphertext_validity_proof_data_with_ciphertext.ciphertext_lo,
        ciphertext_hi: proofs.ciphertext_validity_proof_data_with_ciphertext.ciphertext_hi };
    token.with_memo(memo, vec![me]);
    token.confidential_transfer_transfer(&from, &to, &me, Some(&equality.pubkey()), Some(&ciphertexts), Some(&range.pubkey()), amount, Some(info), &elgamal, &aes, &recipient, auditor.as_ref(), &[&owner]).await?;
    println!("paid, with the memo {memo}");
    Ok(())
}
