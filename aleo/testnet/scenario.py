"""One business month on Aleo's PUBLIC testnet, in a test stablecoin held in Aleo's own token_registry.aleo (the
program Aleo's real stablecoins use).

    python3 -I testnet/scenario.py <run name>

The company holds testnet credits from the faucet. It passes some to the issuer and the customer for their fees. The
issuer registers a test token in token_registry.aleo and issues 100,000 privately to the company and 5,000 to the
customer; the company pays three contractors four times and the customer pays the company, all as private records.
Writes testnet/runs/<name>/plan.txt and state.json (the start height and the token id). Keys: testnet/keys/<name>.json
(made for this test only, never printed; passed to Leo through the environment, not the command line).
"""
import json
import os
import random
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
API = "https://api.explorer.provable.com/v1"
LEO = os.path.join(HERE, "..", "tools", "bin", "leo")
REGISTRY = os.path.join(HERE, "token_registry.aleo")
KEYS = {n: json.load(open(os.path.join(HERE, "keys", f"{n}.json"))) for n in ("issuer", "company", "alice", "bob", "carol", "customer")}


def units(s: str, kind: str = "u128") -> str:
    w, f = (s.split(".") + ["0"])[:2]
    return f"{int(w) * 10**6 + int((f + '000000')[:6])}{kind}"


def fetch(url: str):
    # curl, as some Pythons come without a certificate store, and TLS checks are never turned off.
    out = subprocess.run(["curl", "-sf", "-m", "30", url], capture_output=True, text=True)
    if out.returncode != 0:
        raise OSError(f"curl {out.returncode}")
    return json.loads(out.stdout)


def get(path: str):
    for attempt in range(10):
        try:
            return fetch(API + "/testnet" + path)
        except Exception:
            time.sleep(3)
    raise SystemExit(f"could not read {path}")


def execute(who: str, fn: str, *inputs: str, path: str = REGISTRY) -> str:
    """Run a function on Aleo testnet as `who`; return the transaction ID once accepted."""
    cmd = [LEO, "execute", fn, *inputs, "--broadcast", "--network", "testnet", "--endpoint", API, "-y", "--path", path]
    env = dict(os.environ, PRIVATE_KEY=KEYS[who]["private_key"])
    out = subprocess.run(cmd, capture_output=True, text=True, env=env)
    text = re.sub(r"\x1b\[[0-9;]*m", "", out.stdout + out.stderr)
    m = re.search(r"transaction ID: '(at1[a-z0-9]+)'", text)
    if not m or "Transaction accepted" not in text:
        raise SystemExit(f"{fn} failed:\n" + "\n".join(l for l in text.splitlines()[-15:] if "rivate" not in l))
    return m.group(1)


def record(tx: str, index: int) -> str:
    """Output `index` of the transaction's token_registry transition: a record ciphertext."""
    for _ in range(40):
        try:
            t = fetch(f"{API}/testnet/transaction/{tx}")
            break
        except Exception:
            time.sleep(3)
    for tr in t["execution"]["transitions"]:
        if tr["program"] == "token_registry.aleo":
            return tr["outputs"][index]["value"]
    raise SystemExit(f"no token_registry transition in {tx}")


def main() -> None:
    run = os.path.join(HERE, "runs", sys.argv[1])
    os.makedirs(run, exist_ok=True)
    start = int(get("/block/height/latest"))
    token_id = f"{random.SystemRandom().randrange(1, 2**200)}field"
    json.dump({"start_height": start, "token_id": token_id}, open(os.path.join(run, "state.json"), "w"))

    # Fee credits for the issuer and the customer, from the company's faucet credits.
    for n, amt in (("issuer", "3"), ("customer", "1")):
        execute("company", "credits.aleo::transfer_public", KEYS[n]["address"], units(amt, "u64"), path=REGISTRY)
        print(f"credits: company -> {n} {amt}", flush=True)

    name = int.from_bytes(b"BOOKS TEST USD", "big")
    symbol = int.from_bytes(b"BTUSD", "big")
    execute("issuer", "token_registry.aleo::register_token", token_id, f"{name}u128", f"{symbol}u128", "6u8",
            units("1000000000"), "false", KEYS["issuer"]["address"])
    print("token registered", flush=True)
    hold = {}
    for n, amt in (("company", "100000"), ("customer", "5000")):
        tx = execute("issuer", "token_registry.aleo::mint_private", token_id, KEYS[n]["address"], units(amt), "false", "4294967295u32")
        hold[n] = record(tx, 0)
        print(f"issued: {n} {amt} ({tx[:10]})", flush=True)

    plan = []

    def pay(frm: str, to: str, amount: str) -> None:
        tx = execute(frm, "token_registry.aleo::transfer_private", KEYS[to]["address"], units(amount), hold[frm])
        hold[frm] = record(tx, 0)   # the change, back to the payer
        plan.append(f"pay {to} {amount}" if frm == "company" else f"receive {frm} {amount}")
        print(f"{frm} -> {to} {amount} ({tx[:10]})", flush=True)

    pay("company", "alice", "2500.00")
    pay("company", "bob", "3100.50")
    pay("company", "carol", "1875.25")
    pay("customer", "company", "1234.56")
    pay("company", "alice", "400.00")
    open(os.path.join(run, "plan.txt"), "w").write("\n".join(plan) + "\n")
    print(f"run {sys.argv[1]} done; plan lines: {len(plan)}; start height {start}")


if __name__ == "__main__":
    main()
