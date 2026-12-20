# cbooks-seal/1

Seals a closed period of books, and checks a seal without trusting the software or the person that made it.

| part | what it is |
|---|---|
| fingerprint | SHA-256 over a list of every file in the close (name, size, SHA-256 of each) |
| signatures | SLH-DSA-SHA2-128s (FIPS 205: hash-based, post-quantum) and Ed25519 (for today's tools), over the same short statement. The seal is valid only if both verify |
| anchor (optional) | the fingerprint written on chain from the account's own address: proof that the files existed, exactly as they are, no later than that block |
| cbom | which cryptography protects each part of the books, and how it stands against a quantum computer |

Needs Node 20.11 or later and OpenSSL 3.5 or later (the first with SLH-DSA), named by `OPENSSL`. macOS ships
LibreSSL as `openssl`: point `OPENSSL` at a real one, such as Homebrew's `/opt/homebrew/bin/openssl`.

    npm ci
    node seal.mjs <close folder> --account <account> --from 2026-12-01T00:00:00Z --to 2027-01-01T00:00:00Z [--keys DIR] [--rail zama] [--anchor --rpc URL]
    node verify.mjs <close folder> [--rpc URL]
    node test.mjs            # seal, check, then catch a one-cent change and a flipped signature bit
    node crosscheck.mjs      # noble and OpenSSL must accept each other's SLH-DSA signatures

The account is an EVM address, or any network's account (CAIP-10). `--rail zama` adds to the cbom what protects Zama's own
amounts; without it the cbom speaks for the seal alone.

Keys are made on first use in `--keys` (by default `~/.cbooks/seal/<account>`). Keep them out of any repository.
To anchor, `ANCHOR_MNEMONIC_FILE` holds the account's key (index `ANCHOR_INDEX`, 0 by default).

`verify.mjs` recomputes every file's hash and the fingerprint, rebuilds the signed statement, checks the post-quantum
signature in two independent implementations (noble in JavaScript, OpenSSL in C) and the Ed25519 signature, and, given
an endpoint for the anchor's chain, checks that the anchor transaction exists, came from the account, carries this
fingerprint and was made after the period ended. The seal also says how to check it by hand with OpenSSL.

The noble library (`@noble/post-quantum` 0.7.1) has been audited only by its author; OpenSSL's implementation is the
second, independent check.
