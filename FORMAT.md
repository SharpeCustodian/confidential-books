# The books' record format (version 1)

Every reader in this repository writes the same files for a confidential token account, whatever the network. Books
from several networks can then be put side by side, and a movement between two of the owner's accounts can be checked
from both ends.

Rules for every file:

- Amounts are decimal strings in the token's own units (six decimals for the stablecoins read here), never floats.
- Times are UTC, written `YYYY-MM-DDTHH:MM:SSZ`.
- CSV with a header row. A field that holds a comma, a quote or a line break is quoted, with quotes doubled.

## ledger.csv: one row per movement

    rail,token,account,time_utc,block,transaction,movement,visibility,party,amount,balance_after,matched,checks

| column | meaning |
|---|---|
| rail | the network and kind of account: `zama` (an ERC-7984 token on Ethereum), `solana` (Token-2022 with confidential transfers) |
| token | the token: the ERC-7984 contract address, or the Solana mint |
| account | the account read: an Ethereum address, or a Solana token account |
| time_utc | the block's time |
| block | the block number (Ethereum) or slot (Solana) |
| transaction | the transaction's id: the line back to the chain |
| movement | `funded`, `paid`, `received`, `public to private`, `private to public` (within one account), `to own account`, `from own account` (between two of the owner's accounts), `fee`, `opening` (what the account held before the first block read; its transaction is `opening@<block>`) |
| visibility | `private` or `public`: which balance the movement changed |
| party | who was paid or who paid, by the name the owner gave it; `issuer` for funding; empty for a move between the owner's own balances |
| amount | signed: money in is positive, money out negative. A move between the owner's own balances carries the amount moved, positive: it changes neither total |
| balance_after | the private balance after the movement, when the owner can read it; else empty |
| matched | the plan line it matched (`plan: pay alice`), `funding`, `-`, or `NOT IN PLAN: …` when a plan was given and nothing on it matches |
| checks | how the amount was confirmed (`two reads agree`), or what failed (`TWO READS DISAGREE: …`, `COULD NOT decrypt`) |

**Two reads.** A reader confirms every amount from two independent places on the chain. On Zama: the transfer's own
encrypted amount, and the step in the account's encrypted balance across the transfer's block. On Solana: the amount in
the transfer's proof, decrypted with the owner's key, and the step between two balances only the owner can decrypt.
A row whose two reads disagree is never silently booked.

## journal.csv: double entry, two lines per movement

    rail,date,journal,narration,account,debit,credit,party,reference

| column | meaning |
|---|---|
| rail | as above |
| date | `YYYY-MM-DD` (UTC) |
| journal | an id unique within the rail: `ZAMA-0001`, `SOL-0001` |
| narration | `Payment to alice`, `Payment from customer`, `Funding received`, `Moved to private balance`, … |
| account | a default account name, below; the owner maps each to its own chart of accounts |
| debit, credit | one of the two is filled on each line; every journal's debits equal its credits |
| party | the counterparty, for the contact field of an accounting system |
| reference | the transaction id |

Default accounts: `Stablecoin - Zama private`, `Stablecoin - Solana private`, `Stablecoin - Solana public` (one cash
account per rail and balance), `Opening balances`, `Contractor payments`, `Customer receipts`, `Funding clearing`,
`Network fees`, and `Transfers between own accounts`. A move out of one of the owner's accounts and its arrival in
another both pass through `Transfers between own accounts`: once every rail's books are put together, that account
must net to zero, and anything left in it is a move that left and never arrived, or arrived from nowhere.

**Fees** are booked one by one when the network takes them in the token itself. Fees paid in another token (ETH,
SOL) are listed in `fees.csv` unvalued: valuing them needs a price, which these books do not take on trust.

## The vault close (Zama confidential vaults)

A depositor in a confidential vault holds more than one token: confidential USDC, confidential vault shares, and money
waiting in deposit or withdrawal batches. The vault reader writes a complete close instead:

| file | what it holds |
|---|---|
| `movements.csv` | every movement of the depositor's tokens in the period, labelled (`shield`, `deposit-join`, `deposit-claim`, `withdraw-join`, …) |
| `journal.csv` | double entry, `entry,time,tx,account,debit,credit,memo`: the vault position at fair value (shares × the vault's own price), marked before every movement, with yield and batch-rate rounding booked separately |
| `daily-marks.csv` | at each mark: the shares decrypted from the chain against the shares the ledger says were held, and the position's value |
| `public-view.csv` | what anyone could see of the same activity without a key: each batch's total and rate, and how many joined it |
| `close.md` | opening and closing balances, income, and every check |

The vault journal keeps its own columns for now; moving it onto `journal.csv` above is planned.

## The seal

A closed period can be sealed with [`seal/`](seal): a fingerprint of every file, two signatures (one post-quantum),
and optionally the fingerprint written on chain. Anyone can then check that the files are exactly the ones that were
closed, without trusting whoever sealed them.
