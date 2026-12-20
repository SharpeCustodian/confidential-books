# `payment-request/0`: being paid for something in particular

A payment arrives. Which invoice was it for? A bank transfer has a field for that. On a private network the books often cannot
even say who paid, so whoever is to be paid has to arrange it beforehand: each invoice gets a request, which says where to pay
and what will say which payment it is.

```json
{
  "version": "payment-request/0",
  "id": "INV-1041",
  "grant": "urn:uuid:…",
  "account": "<CAIP-10>",
  "asset": "<CAIP-19>",
  "amount": "1234.56",
  "unit": "USDC",
  "payer": "Customer Ltd",
  "due": "2027-01-15",
  "issued_at": "2026-12-15T09:00:00Z",
  "to": "0x…",
  "uri": "ethereum:0x…@1/transfer?address=0x…&uint256=1234560000",
  "carry": { "in": "address" }
}
```

| field | required | meaning |
|---|---|---|
| `id` | yes | the invoice's number: up to 31 letters, digits and `.` `_` `/` `-`, beginning with a letter or a digit, which every network's note can hold. It is compared without regard to case, and used once |
| `grant` | no | the grant whose reads will show the payment |
| `account`, `asset`, `amount` | yes | who is to be paid, in what, and how much |
| `unit` | no | what the payer knows the asset as, for the words they are sent. The asset is what counts |
| `payer`, `due` | no | who is asked, by the name the books use for them, and by when |
| `payee` | no | who is paid, by the name the payer knows |
| `to` | yes | where to pay, as the payer's wallet takes it |
| `uri` | no | a link that has a wallet make the payment, where the network has one (EIP-681 on EVM chains) |
| `carry` | yes | what will say which payment it is (below) |
| `signature` | no | the payee's, over everything else ([below](#signed)) |

## What says which payment it is

| `carry.in` | what it is | here |
|---|---|---|
| `address` | an address made for this invoice alone. Any wallet can pay it, with nothing to remember and nothing that tells others whose it is | `erc5564-viewing-key` |
| `note` | a note the payer puts on the payment: `carry.value`, as `carry.how` says | `railgun-viewing-key` (the payment's memo, encrypted to the two of them), `tempo-zone-reader` (a memo inside the zone, which its operator sees too), `canton-read-as` (the token standard's reason, which the parties and the token's issuer see), `solana-ct-owner-keys` (a memo, which anyone can read) |
| `nothing` | the network gives a payment nothing of its own: it is known by its exact amount | every other method here |

An adapter whose method is paid by `address` or by `note` says so in its manifest (`receive` in the method, and in `actions`),
and is asked for one with a `receive-request/0`: the grant, its material, the asset, the `reference` (the invoice's number) and
the amount. It answers with `receive` in its result: `to`, `uri` and `carry`.

### An address for an invoice on ERC-5564

The payer of a stealth address usually makes it and announces it. Here whoever is paid makes it, from the keys they published,
with an ephemeral private key that follows from the viewing key and the invoice's number:

```
ephemeral = HMAC-SHA256(viewing private key, "payment-request/0 erc5564:1 " + ID) mod (n - 1) + 1
```

with `ID` the number in capitals and `n` the order of secp256k1; the address then follows as the standard says (scheme 1). So:

- the payer needs no stealth wallet: it is a plain transfer to a plain address;
- whoever holds the viewing key finds the address again from the number alone, and nothing else has to be kept;
- only the owner's spending key spends from it;
- no one else can tell whose it is, until what it holds is spent together with something known to be theirs.

Nobody announced it, so a read knows of the payment only when told of the invoice: `references` in the read's request lists the
numbers, and the result's notes say when none were given. `carry.announcement` holds what would announce it, for an owner who
wants any wallet that knows ERC-5564 to find it: the owner sends it to the announcer, from an address of no meaning.

## Signed

Whoever can change a request on its way to the payer can put their own address in it, and be paid instead. The same is done
with the bank details on ordinary invoices, and nothing in a request shows it. So a request can be signed:

```json
"signature": { "alg": "Ed25519", "key": "<the public key, SPKI in DER, base64>", "value": "<base64>" }
```

- **What is signed** is the line `confidential-books payment-request/0`, a line feed, and the request without its `signature` as
  canonical JSON ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)): no spaces, every object's fields in order of name.
- **Whose signature it is** is the key's SHA-256, as `sha256:…`. Anyone can sign with a key of their own, so a sound signature
  alone means nothing: the payer is given the key's SHA-256 once, some other way than beside an invoice (by telephone, in the
  contract), and compares. A request never carries a hint of which key is right.
- **The payer checks** that the file says each thing once, that the signature is over what it says, and that the key is the one
  they were given. Until all three hold, they are not shown where to pay. A file that has a field twice is refused, as a person
  would read the one and a program the other.

## Which payment was for which invoice

`reference` in a movement ([movement.md](movement.md)) is the invoice whose own address it was paid to, or the note on it. Then:

1. **A payment is for the invoice it names**: by its address, or by a note that is the number or has it as a word. One that
   names several is no one's until someone says.
2. **One that names none is matched by its exact amount only where nothing else fits**: one open invoice of that amount, asked
   for before the payment and not of another payer, and no other payment it could as well be. It is said to be a guess,
   wherever it is shown. A note with a number in it that names no invoice here is not overruled by an amount.
3. **Everything else is said**: a payment no invoice explains, one in another asset, and one that could be for either of two.
4. **The books name whoever was asked** for a payment that named its invoice, where they have no name of their own for the
   address it came from. Who paid, as the network shows it, stays in the read.
5. An invoice is `paid`, `overpaid`, `part paid`, `overdue` or `unpaid` by what came for it, over as many reads as are given.

Where others can read the note, `carry.how` says so. It should then say the number and nothing more, and the number should
tell a stranger nothing either.

A note is written by a stranger. It is kept as one line of at most 200 characters, without control characters or marks that turn
text around, and a note that a spreadsheet would take for a formula is written so that it is not one.
