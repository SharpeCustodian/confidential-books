"""The shared test's cases for the Aleo adapter (spec/adapter.md), after fresh.sh (Leo's devnode running, the month made):
writes the view-key files, the grants and conformance-case.json into OUT (a scratch folder), for
    npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json
The company's month, from scenario.py: 100,000 minted to it; payments of 2,500, 3,100.50, 1,875.25 and 400; 1,234.56 from
the customer; 99.99 to bob; and what wallets do besides, of which splitting and joining its records and taking a credential move nothing,
though each costs its fee. Balance 93,230.82; and 440 of another token of the same program.
    OUT=<scratch folder> python3 -I test/conformance.py"""
import datetime, hashlib, json, os, re, shutil, subprocess, urllib.request

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.environ["OUT"]
os.makedirs(OUT, mode=0o700, exist_ok=True)
keys = {n: json.load(open(os.path.join(HERE, "keys", f"{n}.json"))) for n in ("company", "alice")}


def material(name, text):
    path = os.path.join(OUT, name)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, text.encode())
    os.close(fd)
    return path, "sha256:" + hashlib.sha256(text.encode()).hexdigest()


net = "aleo:testnet"
company = f"{net}:{keys['company']['address']}"
vk, vk_fp = material("company.vk", keys["company"]["view_key"])            # the view key alone: it cannot spend
alice_vk, alice_fp = material("alice.vk", keys["alice"]["view_key"])
# the issuer, whose key is Leo's published one, and to whom a copy of each payment made with a credential goes
leo = subprocess.run([os.environ["LEO"], "account", "import", "APrivateKey1zkp8CZNn3yeCseEtxuVPbDCwSyhGW6yZKUYKfgXmcpoGPWH"], capture_output=True, text=True).stdout
issuer, issuer_vk = (next(w for w in leo.split() if w.startswith(k)) for k in ("aleo1", "AViewKey1"))
issuer_path, issuer_fp = material("issuer.vk", issuer_vk)
whole, whole_fp = material("company-keys.json", json.dumps(keys["company"]))  # a keys file holding the private key


START = "2026-12-18T00:00:00Z"


# the blocks that hold the token's transactions, in order: two mints, then the payments; the third payment is carol's
node = lambda path: json.load(urllib.request.urlopen("http://127.0.0.1:3030/testnet" + path))
latest = node("/block/height/latest")
blocks = [b for s in range(0, latest + 1, 50) for b in node(f"/blocks?start={s}&end={min(s + 50, latest + 1)}")]
calls = lambda t: [tr for tr in t["transaction"].get("execution", {}).get("transitions", []) if tr["program"] == "books_token.aleo"]
used = [b["header"]["metadata"] for b in blocks for t in b["transactions"] if calls(t)]
carol = used[4]
MID = datetime.datetime.fromtimestamp(carol["timestamp"], datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def paid_by(address):
    """The fees of the transactions an account made, as the network holds them: each is in what its own fee names as the payer, and the amount."""
    fees = []
    for t in (t["transaction"] for b in blocks for t in b["transactions"] if calls(t)):
        inputs = [i["value"] for i in t["fee"]["transition"]["inputs"]]
        payer = re.search(r"aleo1[a-z0-9]+", json.dumps(t["fee"]["transition"]["outputs"]))
        if payer and payer.group() == address:
            fees.append(f"{sum(int(i[:-3]) for i in inputs if i.endswith('u64')) / 1e6:.6f}")
    return fees


def grant(fp, gid, start=START, token="1field", account=company):
    return {"version": "read-grant/0", "id": f"urn:uuid:aleo-{gid}", "family": "view", "method": "aleo-view-key", "account": account,
            # `_` is percent-encoded in the asset: a CAIP-19 reference allows no underscore
            "assets": [f"{net}/program:books%5Ftoken.aleo/{token}"], "material": {"kind": "view key", "fingerprint": fp, "held_by": "the test"},
            "from": start, "revocable": "none", "issued_by": company, "issued_at": START}


until = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
def request(g, path, settings=None, state=None, fees=False):
    return {**({"state": state} if state else {}), **({"fees": True} if fees else {}),"version": "read-request/0", "action": "read", "grant": g, "material": path, "period": {"from": g["from"], "until": until},
            "endpoints": ["http://127.0.0.1:3030"], "settings": settings or {}}


# the program's public calls, kept from nothing before any read: as many as counted in the blocks above, and none twice
state = os.path.join(OUT, "state")
shutil.rmtree(state, ignore_errors=True)
def sync():
    ask = {"version": "sync-request/0", "method": "aleo-view-key", "network": net, "asset": f"{net}/program:books%5Ftoken.aleo",
           "endpoints": ["http://127.0.0.1:3030"], "settings": {}, "state": state}
    answer = subprocess.run([os.path.join(HERE, "books/target/release/aleo-books"), "adapter"], input=json.dumps(ask), capture_output=True, text=True).stdout
    return json.loads(answer)["sync"]
there, kept, again = sum(len(calls(t)) for b in blocks for t in b["transactions"]), sync(), sync()
assert there > 0 and (kept["added"], kept["through"], again["added"]) == (there, str(latest), 0), (there, latest, kept, again)
print(f"PASS  its public history, kept from nothing: all {there} calls of the network's own count, and nothing twice")


since_carol = [["paid", "-1875.250000"], ["received", "1234.560000"], ["paid", "-400.000000"], ["paid", "-99.990000"],
               ["paid", "-10.000000"], ["private to public", "-20.000000"], ["paid", "-5.000000"], ["public to private", "7.000000"]]


cases = [
    {"name": "the company's month, by its view key", "request": request(grant(vk_fp, "company"), vk, state=state, fees=True),
     "expect": {"movements": [["received", "100000.000000"], ["paid", "-2500.000000"], ["paid", "-3100.500000"], *since_carol], "closing": "93230.820000", "fees": paid_by(keys["company"]["address"])}},
    {"name": "another token of the same program", "request": request(grant(vk_fp, "other", token="2field"), vk, state=state),
     "expect": {"movements": [["received", "500.000000"], ["paid", "-60.000000"]], "closing": "440.000000"}},
    {"name": "who is sent a copy of a payment, and holds nothing: a copy is no money", "request": request(grant(issuer_fp, "issuer", account=f"{net}:{issuer}"), issuer_path, state=state),
     "expect": {"movements": [], "closing": "0.000000"}},
    {"name": "a grant that begins mid-month: payments out of records made before it", "request": request(grant(vk_fp, "mid", MID), vk, state=state),
     "expect": {"movements": since_carol, "closing": "93230.820000"}},
    {"name": "the same, told to begin its history there: a record it did not see made is noticed, and no balance stated",
     "request": request(grant(vk_fp, "late", MID), vk, {"history_from": carol["height"]}), "expect": {"movements": since_carol, "balances": 0, "problems": 3}},
    {"name": "Alice's view key, under the company's grant", "request": request(grant(alice_fp, "alice"), alice_vk), "expect": {"error": "material-refused"}},
    {"name": "a keys file that holds the private key", "request": request(grant(whole_fp, "spender"), whole), "expect": {"error": "material-refused"}},
]
out = os.path.join(OUT, "conformance-case.json")
json.dump({"version": "conformance-case/0", "adapter": "aleo", "cases": cases}, open(out, "w"), indent=2)
print(f"{len(cases)} cases written: {out}")
