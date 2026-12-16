# confidential-books: Solana

Books for a Solana Token-2022 account with confidential transfers, read with the account's own decryption keys.

Every confidential amount is read two ways, and they must agree:

- a payment out: the step between two balances only the owner can decrypt, and the amount itself, decrypted from the
  transfer's proof;
- a payment in: the amount from the same proof; then, when the owner applies its pending balance, the step in its
  available balance must equal everything that came in since the last one.

The closing balances (confidential available, confidential pending, public) are decrypted from the account's own state
and must equal what the movements add up to.

## Use

    cargo build --release
    ./target/release/cbooks-solana export-keys <wallet keypair> <keys folder>
    ./target/release/cbooks-solana <rpc url> <keys folder> <token account> <plan file> <names file> [--csv ledger.csv] [--journal journal.csv]

`export-keys` derives the two decryption keys from the wallet once, exactly as the wallet does, into `elgamal.json`
(reads every amount) and `aes.json` (reads the available balance). Neither can sign or spend: keep the wallet key out
of the books. The plan file lists what the owner meant to do (`pay alice 2500.00`, `receive customer 1234.56`); the
names file maps account addresses to names (`ACCT_alice=<address>`).

Also:

    cbooks-solana auditor-key <folder>                                 a new auditor key for a mint
    cbooks-solana audit <rpc url> <auditor keys> <mint> <names file>   every confidential transfer on the mint, as its auditor
    cbooks-solana coins <rpc url> <wallet address>                     the wallet's SOL, tied out

## Test

The tests run on a local chain, never a public network, with exact copies of mainnet's Token-2022 and Record programs:

    solana program dump --url mainnet-beta TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb token2022-mainnet.so
    solana program dump --url mainnet-beta recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 record-mainnet.so
    solana-test-validator --ledger test-ledger --reset --quiet --limit-ledger-size 500000000 \
      --upgradeable-program TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb token2022-mainnet.so none \
      --upgradeable-program recr1L3PCGKLbckBqMNcJhuuyU1zgo8nBhfLVsJNwr5 record-mainnet.so none \
      --deactivate-feature zkdoVwnSFnSLtGJG7irJPEYUpmb4i7sGMGcnN6T9rnC

Then, in another terminal (needs `spl-token` 5.7):

    cargo build --release
    bash tests.sh            # 11 tests: clean and planted months, someone else's key, the exports, a mint set up like mainnet PYUSD
    bash tests-auditor.sh    # 2 tests: the mint auditor's view matches the owner's books; any other key reads nothing

`scenario.sh` makes each test month on a new mint, with throwaway keys made on first run.
