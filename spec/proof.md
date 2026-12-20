# `read-proof/0`: checking books without being able to read them

A view shows an auditor some movements, sealed. The seal says who made it and that nothing was changed since; it cannot say that the
holder showed what the network has. For that the auditor would have to read it again, and reading takes a key.

A proof stands in for the key. It is made by whoever read, travels in the view, and lets anyone read the same period again from
the network: the same movements, in the same amounts, with none missing. It opens what the view shows and nothing else.

```
cbooks view   --holder acme/ --keys acme-keys/ --access <id> --out for-the-auditor/       # carries a proof, where the network allows one
cbooks verify --view for-the-auditor/ --signer sha256:… --endpoint <an endpoint of the auditor's own>
```

## How it works

1. A read asked to `prove` answers with a `proof` beside its books.
2. The checker's software asks the same adapter to `confirm`: the same account and period, the proof where the key was, and an
   endpoint of the checker's choosing. No grant is sent, and no key exists on that side.
3. The adapter reads the network as it always does. Which movements there are, when and with whom is the network's to say. The proof
   only opens amounts, and the adapter believes none it cannot check against the network.
4. The books that come back are set beside the view's: every movement, every balance. What differs is **wrong** or **missing**.
   What the proof does not show is **not proven**, which is said apart: an honest holder cannot always prove everything.

Changing a proof can therefore make it open less, or nothing. It can never make it open something else.

## What each network's proof is

| method | an amount | the balances before and after | that none is missing |
|---|---|---|---|
| `solana-ct-owner-keys` | a zero-knowledge proof, Solana's own, that the transfer's ciphertext is of that amount | the same, of the account's encrypted balance | every step since the account was made, done again on the encrypted balance, gives the one it holds, byte for byte |
| `stellar-confidential-viewing-key` | the secret the payment's two sides share, shown to be theirs without the key | the amount and blinding that open the account's two commitments, as the network shows them at each end | the payments make up the difference between the proven balances |
| `solana-ct-auditor-key` | the same zero-knowledge proof, of the amount as the transfer carries it for the mint's auditor | where the account's first payment is in the period, as for eERC's auditor | the transfers are public instructions |
| `stellar-confidential-auditor-key` | of what the account paid, the secret the auditor's key shares with the payment, shown without the key; of what came in, the amount and blinding that open the payment's own commitment, as that secret would open what the payer had left too | as for the viewing key; where only one end can be opened, the payments give the other | the payments make up the difference between the balances |
| `inco-ctoken-session` | the signatures of Inco's servers over the amount | the same, over the account's balance | the transfers are public events, and the balances differ by them |
| `fhenix-sharing-acp`, `fhenix-token-observer` | the signature of Fhenix's network over the amount | the same, over the account's balance | the transfers are public events, and the balances differ by them |
| `zama-acl-delegation` | what nine of Zama's thirteen key servers signed, each of its own piece of the amount | the same, of the account's balance | the transfers are public events, and the balances differ by them |
| `eerc-owner-key` | the difference between two balances; and for what came in, the one product of the key that opens that payment, shown to be the key's | the same product for the balance's own ciphertext, which holds that amount and no other | the transfers are public events, and the balances differ by them |
| `eerc-auditor-key` | the one product of the auditor's key that opens the payment | where the account's first payment is in the period; otherwise it would take every payment before it, and is said not to be shown | the transfers are public events |

A proof can also be of a [summary](summary.md): of the balances alone with every method above but the auditors' keys, and with
Solana's owner keys of totals, of at least so much at the end, and of never less than so much. It then opens those and no payment.

The other methods make none yet. On networks where payments themselves are private records (Aleo, Railgun, Hinkal, Aztec) and on
stealth addresses, one payment could be shown at a time, and never that there is no other. COTI, Tempo, Canton and MagicBlock
show the public nothing to check an amount against.

## What it does not say

- **Who owns the account**, what a payment was for, or that there is no other account. No network says that.
- **More than its period.** A view of December proves December.
- **Anything, once the endpoint has forgotten.** The checker reads the network for themselves, so the endpoint must still keep the
  period. Stellar's public endpoints keep about a week: check in time, or use one that keeps more.

## What it gives away

Whoever holds a proof can show others that these amounts are true, as they could show the view itself. It shows them nothing more:
each adapter's `proof` source file says why, and what was left out of it for that reason. `--no-proof` makes a view without one.
A proof is never made of a read that was wider than the view, nor of a whole token: it is of one account.

## The file

`proof.json`, in the [view](view.md) and under its seal:

```json
{ "version": "read-proof/0", "method": "solana-ct-owner-keys", "shows": "movements", "proof": { "…": "the adapter's own" } }
```

It says nothing of where or how to read the network: what the reader must be told beyond it, its `settings`, the checker gives
(`--set`), as a file from the holder must not choose for them. `shows` is what it is of: what the
view shows, or the balances where the view shows totals its network cannot prove. A `confirm-request/0` carries the same proof to the adapter
([schema/confirm.schema.json](schema/confirm.schema.json)): the method, the grant's id for the records, the account, the assets, the
period, the proof, the endpoints. The answer is an ordinary [result](adapter.md#the-result), checked as any is.

## For whoever writes an adapter

A method that proves says what: `"proves": ["movements"]`, and `"balances"`, `"totals"`, `"at_least"` or `"never_below"` after it where it can prove
those alone. The adapter lists `confirm` in its `actions`. A read is asked with `prove` for one of them, and answers as ever, with a proof of
that much; `confirm` is asked with `shows`, and answers movements, or for less the summary's lines. Then:

1. Take everything but the amounts from the network: the account's public key, the ciphertexts, the signers, the list of movements.
   A proof that brings any of these proves nothing.
2. Read by the proof with the code that reads by the key, so that the two cannot come to disagree about what happened.
3. Say `COULD NOT READ` of a movement the proof does not open, and state no balance it does not show.
4. Ask of everything in the proof what else it opens.

The [shared test](adapter.md#the-shared-test) reads every case of such a method again by its proof, and then with the proof changed in
several places: other books must never come back as the network's. It does the same with everything less that the method says it proves,
and asks for one unit more than was held.
