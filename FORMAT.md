# The books' record format

Every reader writes version 2: the columns below, and six more at the end (`network`, `family`, `asset`, `account_id`,
`grant`, `reads`), described in [spec/movement.md](spec/movement.md). Software that reads version 1 reads it unchanged.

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
| rail | the network and kind of account: `zama`, `solana`, `aleo`, `hinkal`, … |
| token | the token: its contract, mint or program, as the network names it |
| account | the account read, as the network writes it |
| time_utc | the block's time |
| block | the position on the network: a block, slot, ledger or offset |
| transaction | the transaction's id: the line back to the chain |
| movement | `funded`, `paid`, `received`, `public to private`, `private to public` (within one account), `to own account`, `from own account` (between two of the owner's accounts), `fee`, `opening` (what the account held before the first block read; its transaction is `opening@<block>`) |
| visibility | `private` or `public`: which balance the movement changed |
| party | who was paid or who paid: its address, or the owner's name for it; `hidden` where the network shows no other side; empty for a move between the owner's own balances |
| amount | signed, as it changed the balance read: money in is positive, money out negative |
| balance_after | the balance after the movement, where it is known; else empty |
| matched | the plan line it matched (`plan: pay alice`), `funding`, `-`, or `NOT IN PLAN: …` when a plan was given and nothing on it matches |
| checks | how the amount was confirmed, or what failed: one of the forms in [spec/movement.md](spec/movement.md#checks) |

**Two reads.** A reader confirms every amount from two independent places where the network allows it, such as the
transfer's own amount and the step in the account's balance across its block. Where only a total confirms an amount (a balance that
moved several times in one block, or all of an account's movements against what it holds), the row says `one read, and the total
agrees`: two wrong amounts can make a right total. A row whose two reads disagree is never silently booked.

## journal.csv: double entry, two lines per movement

Made from any read by `cbooks books` ([core](core/README.md#books-for-an-accounting-system)).

    rail,date,journal,narration,account,debit,credit,party,reference,asset

| column | meaning |
|---|---|
| rail | as above |
| date | `YYYY-MM-DD` (UTC) |
| journal | an id of the rail, the month and a number: `ZAMA-202612-0001` |
| narration | `Payment to alice`, `Payment from customer`, `Funding received`, `Moved to private balance`, … |
| account | a default account name, below; the owner maps each to its own chart of accounts |
| debit, credit | one of the two is filled on each line; every journal's debits equal its credits |
| party | the counterparty, for the contact field of an accounting system |
| reference | the transaction id |
| asset | the token of both amounts, by its CAIP-19 id |

Default accounts: `Stablecoin - Zama private`, `Stablecoin - Solana private`, `Network coin - Solana public` (one cash
account per rail and balance, and the coin a network takes its fees in under a name of its own; in books of several tokens one for each token too, its id in brackets after the name, as two
currencies make no sum), `Opening balances`, `Contractor payments`, `Customer receipts`, `Funding clearing`,
`Network fees`, and `Transfers between own accounts`. A move out of one of the owner's accounts and its arrival in
another both pass through `Transfers between own accounts`: once every rail's books are put together, that account
must net to zero, and anything left in it is a move that left and never arrived, or arrived from nowhere.

**Fees** are booked one by one when the network takes them in the token itself. Fees paid in another token (ETH, SOL)
are not in these books: valuing them needs a price, which these books do not take on trust. They are listed in `fees.csv`, below.

## fees.csv: the network fees

Written beside a read that was asked for them (`cbooks read --fees`), by the readers of Zama and Aleo:

    time_utc,transaction,asset,amount

One line for each transaction the account made in the period: what it cost, in the coin the network takes (`asset`, its CAIP-19 id), and
nothing of what it was worth. On Solana the wallet's own books (`solana-wallet`) have every fee as a movement.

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

The vault journal has columns of its own, which are not those of `journal.csv` above.

## The seal

A closed period can be sealed with [`seal/`](seal): a fingerprint of every file, two signatures (one post-quantum),
and optionally the fingerprint written on chain. Anyone can then check that the files are exactly the ones that were
closed, without trusting whoever sealed them.
