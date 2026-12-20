"""The mint's public history, kept as `cbooks follow` keeps it, after test/conformance.py: what was kept is counted against the
chain itself, read here without the reader; a second time it adds nothing. Then the auditor's cases, read from what was kept, for
    npx tsx ../core/cbooks.ts conform $OUT/conformance-kept.json
    OUT=<scratch folder> python3 -I test/followed.py"""
import json, os, shutil, subprocess, time, urllib.request

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT, URL = os.environ["OUT"], "http://127.0.0.1:8899"
TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def rpc(method, *params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    answer = json.load(urllib.request.urlopen(urllib.request.Request(URL, body, {"content-type": "application/json"})))
    if "error" in answer: raise SystemExit(f"{method}: {answer['error']}")
    return answer["result"]


def first_two(data):
    n = 0
    for c in data: n = n * 58 + B58.index(c)
    return (b"\0" * (len(data) - len(data.lstrip("1"))) + n.to_bytes((n.bit_length() + 7) // 8, "big"))[:2]


def there(mint, through):
    """The confidential instructions on the mint: set up or changed, deposits, withdrawals, transfers."""
    n, final = 0, {"commitment": "finalized"}
    for s in rpc("getSignaturesForAddress", mint, {"limit": 1000, **final}):
        if s["err"] or s["slot"] > through: continue
        tx = rpc("getTransaction", s["signature"], {"encoding": "json", "maxSupportedTransactionVersion": 1, **final})
        m, keys = tx["transaction"]["message"], list(tx["transaction"]["message"]["accountKeys"])
        for part in ("writable", "readonly"): keys += (tx["meta"].get("loadedAddresses") or {}).get(part, [])
        for ix in m["instructions"] + [i for g in tx["meta"].get("innerInstructions") or [] for i in g["instructions"]]:
            if keys[ix["programIdIndex"]] != TOKEN_2022: continue
            two = first_two(ix["data"])
            if len(two) == 2 and two[0] == 27 and two[1] in (0, 1, 5, 6, 7, 13) and mint in [keys[i] for i in ix["accounts"][:2]]: n += 1
    return n


cases = json.load(open(os.path.join(OUT, "conformance-case.json")))
auditors = [c for c in cases["cases"] if c["request"]["grant"]["method"] == "solana-ct-auditor-key"]
asset = auditors[0]["request"]["grant"]["assets"][0]
network, mint, state = asset.split("/")[0], asset.split(":")[-1], os.path.join(OUT, "state")
shutil.rmtree(state, ignore_errors=True)
# what is kept is three hundred slots old: wait until the last of the month is
last = rpc("getSignaturesForAddress", mint, {"limit": 1, "commitment": "finalized"})[0]["slot"]
while rpc("getSlot", {"commitment": "finalized"}) < last + 301: time.sleep(1)


def sync():
    ask = {"version": "sync-request/0", "method": "solana-ct-auditor-key", "network": network, "asset": asset, "endpoints": [URL], "settings": {}, "state": state}
    r = subprocess.run(["target/release/cbooks-solana", "adapter"], cwd=HERE, input=json.dumps(ask), capture_output=True, text=True)
    return json.loads(r.stdout).get("sync") or (_ for _ in ()).throw(SystemExit(r.stdout + r.stderr))


kept = sync()
count, again = there(mint, int(kept["through"])), sync()
assert int(kept["through"]) >= last and count > 0 and (kept["added"], again["added"]) == (count, 0), (last, count, kept, again)
print(f"PASS  its public history, kept from nothing: all {count} of the network's own count, and nothing twice")
for c in auditors: c["request"]["state"] = state
json.dump({**cases, "cases": auditors}, open(os.path.join(OUT, "conformance-kept.json"), "w"), indent=2)
