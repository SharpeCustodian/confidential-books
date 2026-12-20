# `public-history/0`: a network's public history, kept

Some reads must replay a whole contract, pool or program from its beginning: on a shielded network an old note can be spent
today, and nothing public says whose it is. Fetched at every read, that history makes a read take hours. Kept, and brought
up to date as the network moves, it makes a read fetch only what is new.

What is kept is what anyone can fetch: every event or call of one contract or program, the same for every account. It holds
nothing decrypted and names no account that was read, so one copy serves every grant, and keeping it needs no grant and no
key ([adapter](adapter.md#what-an-adapter-does), rule 6).

## The file

One file for each source, `history-<network>-<source>.jsonl`, with every character outside `A-Z a-z 0-9 . _ -` written `_`.
One JSON value a line:

```
{"version":"public-history/0","network":"aleo:testnet","source":"token_registry.aleo","first":1026151,"whole":true}
{"height":1026210,"…":"…"}
{"height":1026388,"…":"…"}
{"through":1030000,"hash":"ab1…","sha256":"…"}
```

| line | what it is |
|---|---|
| the header, first | the network (CAIP-2), the source (the contract's address, or the program's id), the `first` position kept, and whether that is the source's own beginning (`whole`) or a later one someone chose |
| an item | one event or call, as its adapter writes it; it has no `through` |
| a mark | every item up to position `through` is above it. `hash` is that position's block hash; `sha256` is the SHA-256 of the mark before it (its `sha256` as text; for the first mark, the SHA-256 of the header line) followed by every line since. A run that adds no items moves the last mark and does not add one |

## Rules

1. **Only what is final is kept.** Where a network does not say what is final, nothing is. Where an endpoint can leave
   out what it has not caught up with yet, as Ethereum's kind do behind a load balancer (an empty list) and Solana's do for an
   address's newest transactions, only what is also some two minutes older than its latest block is kept: a read's balances show
   such a gap, and a kept one would stay.
2. **Only what is above a sound mark counts.** A run that is cut off leaves lines after the last mark: the next run drops them
   and goes on from the mark. The marks are a chain, so the end of the file can be checked without reading the rest, and a
   read checks all of it. They show a file that was cut off or damaged, not one that someone changed: anyone who can write to it can
   make them again. Nothing in it is secret, and everything in it is believed: keep the folder where the program itself is kept.
3. **The network is asked whether the last mark's block is still its own.** If it has another there, the file is begun again.
   An endpoint that does not have that block is behind: the run fails, and the file stays.
4. **One process writes a file at a time.** It names itself in `history-….lock` beside it. Any number may read meanwhile, up
   to the last mark, and fetch the rest for themselves.
5. **A file that begins too late is begun again**, as is one that holds nothing yet. One whose `first` is at or before what a read
   asks for serves it.

## Keeping it up to date

An adapter whose reads replay a source lists `sync` in its manifest's `actions`. It is asked with a request of its own, which
carries no grant and no material:

```json
{
  "version": "sync-request/0",
  "method": "aleo-view-key",
  "network": "aleo:testnet",
  "asset": "aleo:testnet/program:token%5Fregistry.aleo",
  "endpoints": ["https://node-a.example"],
  "settings": {},
  "state": "/path/to/a/folder"
}
```

`asset` is there where the method's source is the asset's own (a token's contract, a program) and absent where every account
on the network shares one (a pool, an announcer). The first endpoint is read from; what a second one is for is the adapter's
own to say. The adapter brings the source's history up to the network's present and answers with `sync` in its result:

```json
{ "version": "read-result/0", "adapter": { "name": "aleo", "release": "0.3.0" },
  "sync": { "source": "token_registry.aleo", "through": "22777058", "time": "2026-12-19T00:40:00Z", "added": 12 } }
```

`added` is how many items this run added. Where another process is keeping the file, the adapter writes nothing and answers
with how far that one is.

`cbooks follow` does this for a list of sources, again and again ([core](../core/README.md#following-the-networks)), so that
a read finds its history already there.
