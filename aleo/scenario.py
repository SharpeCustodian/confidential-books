"""One business month on the local Aleo devnode (never a public network), with books_token.aleo.

    python3 scenario.py

Funds each test account with fee credits, mints 100,000 to the company and 5,000 to a customer. The company pays three contractors five
times and the customer pays the company; then the company does what wallets do besides paying: it splits and joins its records, takes a
credential and pays with it, holds another token of the same program, and moves money out of its private balance and back.
Keys come from keys/<name>.json (local test keys) and are never printed.
"""
import json
import os
import re
import subprocess
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
NODE = "http://127.0.0.1:3030"
LEO = os.environ.get("LEO", os.path.join(HERE, "tools", "bin", "leo"))   # Leo 4.4.6
DEV = "APrivateKey1zkp8CZNn3yeCseEtxuVPbDCwSyhGW6yZKUYKfgXmcpoGPWH"   # Aleo's published local-devnet key
KEYS = {n: json.load(open(os.path.join(HERE, "keys", f"{n}.json"))) for n in ("company", "alice", "bob", "carol", "customer")}

TOKEN, OTHER = "1field", "2field"   # the program holds more than one token, as Aleo's token registry does


def units(s: str) -> str:
    w, f = (s.split(".") + ["0"])[:2]
    return f"{int(w) * 10**6 + int((f + '000000')[:6])}u128"


def get(path: str):
    return json.load(urllib.request.urlopen(NODE + path))


def execute(private_key: str, fn: str, *inputs: str) -> str:
    """Run a function on the devnode; return the transaction ID once it is accepted."""
    cmd = [LEO, "execute", fn, *inputs, "--broadcast", "--network", "testnet", "--endpoint", NODE,
           "--private-key", private_key, "--devnet", "-y", "--path", os.path.join(HERE, "books_token")]
    out = subprocess.run(cmd, capture_output=True, text=True)
    text = re.sub(r"\x1b\[[0-9;]*m", "", out.stdout + out.stderr)
    m = re.search(r"transaction ID: '(at1[a-z0-9]+)'", text)
    if not m or "Transaction accepted" not in text:
        raise SystemExit(f"{fn} failed:\n" + "\n".join(l for l in text.splitlines()[-12:] if "Private" not in l))
    return m.group(1)


def record(tx: str, index: int) -> str:
    """Output `index` of the transaction's books_token transition: a record ciphertext."""
    for _ in range(20):
        try:
            t = get(f"/testnet/transaction/{tx}")
            break
        except Exception:
            time.sleep(1)
    for tr in t["execution"]["transitions"]:
        if tr["program"] == "books_token.aleo":
            return tr["outputs"][index]["value"]
    raise SystemExit(f"no books_token transition in {tx}")


def main() -> None:
    for n, k in KEYS.items():
        execute(DEV, "credits.aleo::transfer_public", k["address"], "10000000u64")
    holding = {}   # each party's record to spend next
    holding["company"] = record(execute(DEV, "books_token.aleo::mint_private", KEYS["company"]["address"], units("100000"), TOKEN), 0)
    holding["customer"] = record(execute(DEV, "books_token.aleo::mint_private", KEYS["customer"]["address"], units("5000"), TOKEN), 0)

    def pay(frm: str, to: str, amount: str):
        tx = execute(KEYS[frm]["private_key"], "books_token.aleo::transfer_private", holding[frm], KEYS[to]["address"], units(amount))
        holding[frm] = record(tx, 0)          # the change, back to the payer
        print(f"{frm} -> {to} {amount} ({tx[:10]})", flush=True)

    pay("company", "alice", "2500.00")
    pay("company", "bob", "3100.50")
    pay("company", "carol", "1875.25")
    pay("customer", "company", "1234.56")
    pay("company", "alice", "400.00")
    pay("company", "bob", "99.99")
    wallet(holding["company"])


def wallet(held: str) -> None:
    """What an account does besides paying, from the record it holds: its records split and joined, a credential taken and a payment made
    with it, another token of the same program received and paid, and money taken out of the private balance, burned, and brought into it."""
    key, me = KEYS["company"]["private_key"], KEYS["company"]["address"]
    do = lambda fn, *inputs: execute(key, f"books_token.aleo::{fn}", *inputs)
    other = record(execute(DEV, "books_token.aleo::mint_private", me, units("500"), OTHER), 0)
    parts = do("split", held, units("1000"))
    held = record(do("join", record(parts, 0), record(parts, 1)), 0)
    paid = do("transfer_private_with_creds", KEYS["carol"]["address"], units("10"), held, record(do("get_credentials"), 0))
    held = record(paid, 1)
    do("transfer_private", other, KEYS["bob"]["address"], units("60"))
    held = record(do("transfer_private_to_public", me, units("20"), held), 0)
    do("burn_private", held, units("5"))
    do("transfer_public_to_private", me, units("7"), TOKEN)
    print("what wallets do: done")


if __name__ == "__main__":
    main()
