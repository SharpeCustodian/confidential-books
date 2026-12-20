"""The shared test's cases for the Solana adapter (spec/adapter.md), on the local validator (README.md, Test).

Makes one month on a new mint whose issuer names auditor A (scenario.sh, with a payment to a second account of the
company's own), then the issuer rotates the auditor to B and the company pays alice 77.77, which alice leaves pending.
Writes the keys files, grants and conformance-case.json into OUT (a scratch folder), for
    npx tsx ../core/cbooks.ts conform $OUT/conformance-case.json
    OUT=<scratch folder> python3 -I test/conformance.py"""
import datetime, hashlib, json, os, subprocess, sys, time, urllib.request

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.environ["OUT"]
URL = "http://127.0.0.1:8899"
B = os.path.join(HERE, "target", "release", "cbooks-solana")
os.makedirs(OUT, mode=0o700, exist_ok=True)


def run(*args, env=None):
    r = subprocess.run(args, cwd=HERE, stdout=subprocess.PIPE, text=True, env={**os.environ, **(env or {})})     # what it complains of is shown
    if r.returncode:
        sys.exit(f"{' '.join(args[:3])} … failed (exit {r.returncode})\n{r.stdout}")
    return r.stdout.strip()


def rpc(method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    return json.load(urllib.request.urlopen(urllib.request.Request(URL, body, {"content-type": "application/json"})))["result"]


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def settle():
    target = rpc("getSlot", [{"commitment": "confirmed"}])
    while rpc("getSlot", [{"commitment": "finalized"}]) < target:
        time.sleep(1)


def fingerprint(path):
    return "sha256:" + hashlib.sha256(open(path, "rb").read()).hexdigest()


# the keys: the owners' decryption keys, three auditor keys (A is named first, B after the rotation, C never)
keys = {}
for who in ("company", "alice", "carol"):
    keys[who] = os.path.join(OUT, f"{who}-keys.json")
    run(B, "export-keys", f"keys/{who}.json", keys[who])
for a in ("A", "B", "C"):
    keys[a] = os.path.join(OUT, f"auditor-{a}.json")
    if os.path.exists(keys[a]):
        os.remove(keys[a])
public = {a: run(B, "auditor-key", keys[a]) for a in ("A", "B", "C")}
wallet = os.path.join(HERE, "keys", "company.json")      # the company's wallet keypair: it can sign

start = int(time.time()) - 60
run("bash", "scenario.sh", "conform", env={"AUDITOR": public["A"], "SECOND": "250.00"})
state = dict(l.split("=", 1) for l in open(os.path.join(HERE, "runs", "conform", "state.env")).read().split())
mint = state["MINT"]
# what a stranger can do to an account that is not its own. The customer pays carol, then puts the proof of another amount where the
# payment's was; then deposits into its own account, and applies it, each time naming the company's after its own
stranger = lambda what, to, *amounts: run("test/memo/target/release/stranger", what, URL, mint, "keys/customer.json", state["ACCT_customer"], state[to], *amounts)
cli = ["spl-token", "--config", "runs/issuer-cli.yml", "--url", URL, "--program-2022"]
stranger("reuse", "ACCT_carol", "12340000", "99990000")
run(*cli, "mint", mint, "5", state["ACCT_customer"], "--mint-authority", "keys/issuer.json", "--fee-payer", "keys/issuer.json")
stranger("name", "ACCT_company", "5000000")
# the company tries to pay more in the open than it has there: nothing moves, and its wallet pays the fee
run("test/memo/target/release/stranger", "fail", URL, mint, "keys/company.json", state["ACCT_company"], state["ACCT_alice"], "999999000000")
settle()
rotated = int(time.time()) - 3          # after everything the month did (it is final), before the rotation below
run(*cli, "update-confidential-transfer-settings", "--auditor-pubkey", public["B"], "--confidential-transfer-authority", "keys/issuer.json",
    "--fee-payer", "keys/issuer.json", mint)
run(*cli, "transfer", mint, "77.77", state["ACCT_alice"], "--confidential", "--owner", "keys/company.json", "--fee-payer", "keys/company.json")
# another month, on a mint set up as PYUSD is: every payment on it takes the form that carries a fee, though the fee is 0
run("bash", "scenario.sh", "conform-fee", env={"LIKE": "pyusd"})
fees = dict(l.split("=", 1) for l in open(os.path.join(HERE, "runs", "conform-fee", "state.env")).read().split())
# and one on a mint that takes 1% of every payment, 20.00 at most: what comes in is less than what was sent
run("bash", "scenario.sh", "conform-taken", env={"FEE": "100"})
taken = dict(l.split("=", 1) for l in open(os.path.join(HERE, "runs", "conform-taken", "state.env")).read().split())
settle()
until = int(time.time()) + 86400

net = "solana:" + rpc("getGenesisHash", [])[:32]
issuer = net + ":" + run("solana-keygen", "pubkey", "keys/issuer.json")
owner = net + ":" + run("solana-keygen", "pubkey", "keys/company.json")


def grant(gid, method, material, account=None, asset=False):
    g = {"version": "read-grant/0", "id": f"urn:uuid:solana-{gid}", "family": "decrypt", "method": method,
         "material": {"kind": "the mint's auditor ElGamal key" if method == "solana-ct-auditor-key" else "ElGamal and AES decryption keys",
                      "fingerprint": fingerprint(material), "held_by": "the test"},
         "from": iso(start), "revocable": "forward" if method == "solana-ct-auditor-key" else "none",
         "issued_by": issuer if method == "solana-ct-auditor-key" else owner, "issued_at": iso(start)}
    if account:
        g["account"] = f"{net}:{state['ACCT_' + account]}"
    if asset:
        g["assets"] = [f"{net}/token:{mint}"]
    return g


def request(g, material, frm=start, to=until):
    return {"version": "read-request/0", "action": "read", "grant": g, "material": material, "period": {"from": iso(frm), "until": iso(to)},
            "endpoints": [URL], "settings": {}}


def owner_case(name, gid, account, material, expect, keys_file=None, frm=start):
    return {"name": name, "request": request(grant(gid, "solana-ct-owner-keys", keys_file or material, account), material, frm), "expect": expect}


def auditor_case(name, gid, material, expect, account=None, frm=start, to=until):
    return {"name": name, "request": request(grant(gid, "solana-ct-auditor-key", material, account, asset=True), material, frm, to), "expect": expect}


def on(other, name, gid, account, material, expect):     # an owner's case on another mint's accounts
    return {"name": name, "request": request({**grant(gid, "solana-ct-owner-keys", material, account), "account": f"{net}:{other['ACCT_' + account]}"}, material), "expect": expect}


def sol(address, frm):
    """A wallet's SOL since a time, as the network has it before and after each of its transactions: the fees it paid, what else it gained or
    lost, and what it holds."""
    holds, listed, rows, opening = rpc("getBalance", [address, {"commitment": "finalized"}])["value"], rpc("getSignaturesForAddress", [address, {"limit": 1000, "commitment": "finalized"}]), [], None
    assert len(listed) < 1000
    for s in reversed([s for s in listed if s["blockTime"] >= frm]):
        t = rpc("getTransaction", [s["signature"], {"encoding": "json", "maxSupportedTransactionVersion": 1, "commitment": "finalized"}])
        at = t["transaction"]["message"]["accountKeys"].index(address)
        before, after, fee = t["meta"]["preBalances"][at], t["meta"]["postBalances"][at], t["meta"]["fee"] if at == 0 else 0
        opening = before if opening is None else opening
        rows += [["fee", -fee]] if fee else []
        rows += [["received" if after - before + fee > 0 else "paid", after - before + fee]] if after - before + fee else []
    assert (opening or 0) + sum(r[1] for r in rows) == holds or opening is None
    nine = lambda n: f"{'-' if n < 0 else ''}{abs(n) // 10**9}.{abs(n) % 10**9:09d}"
    return {"movements": [[k, nine(n)] for k, n in rows], "closing": nine(holds)}


def wallet_case(name, gid, frm):
    g = {"version": "read-grant/0", "id": f"urn:uuid:solana-{gid}", "family": "public", "method": "solana-wallet", "account": owner, "from": iso(start), "revocable": "none", "issued_by": owner, "issued_at": iso(start)}
    return {"name": name, "request": request(g, None, frm), "expect": sol(owner.split(":")[2], frm)}


u = lambda x: f"{x:.6f}"
company = [["public to private", u(100000)], ["paid", u(-2500)], ["paid", u(-3100.50)], ["paid", u(-1875.25)], ["received", u(1234.56)],
           ["paid", u(-400)], ["private to public", u(-5000)], ["to own account", u(-250)]]
everyone = [["public to private", u(100000)], ["public to private", u(5000)], ["paid", u(-2500)], ["received", u(2500)], ["paid", u(-3100.50)],
            ["received", u(3100.50)], ["paid", u(-1875.25)], ["received", u(1875.25)], ["paid", u(-1234.56)], ["received", u(1234.56)],
            ["paid", u(-400)], ["received", u(400)], ["private to public", u(-5000)], ["to own account", u(-250)], ["from own account", u(250)],
            ["paid", u(-12.34)], ["received", u(12.34)], ["public to private", u(5)]]
after = [["paid", u(-77.77)], ["received", u(77.77)]]
# what the payers wrote (scenario.sh): the customer on what it paid, the company on alice's second payment
said = lambda moves: [{u(1234.56): "INV-2041", u(400): "for invoice A-77"}.get(m[1].lstrip("-"), "") for m in moves]
cases = [
    wallet_case("the company's wallet: its SOL, every fee it paid, that of a payment that failed among them", "sol", start),
    wallet_case("the same from the rotation on, with what it held then", "sol-later", rotated),
    owner_case("the company's month, by its decryption keys", "company", "company", keys["company"],
               {"movements": company + [["paid", u(-77.77)]], "references": said(company) + [""], "closing": u(88031.04)}),
    owner_case("the company from the rotation on, with 88,108.81 in the account when it begins", "company-later", "company", keys["company"],
               {"movements": [["paid", u(-77.77)]], "closing": u(88031.04)}, frm=rotated),
    on(fees, "a month on a mint like PYUSD, whose payments carry a fee of 0", "company-fee", "company", keys["company"], {"movements": company[:-1], "closing": u(88358.81)}),
    on(taken, "the company's month on a mint that takes 1%: paid in full, received less the fee", "taken", "company", keys["company"],
       {"movements": [["received", u(1222.2144)] if m[0] == "received" else m for m in company[:-1]], "closing": u(88346.4644)}),
    on(taken, "alice's on the same mint: 20.00 kept of the first payment, the most it takes, and 4.00 of the second", "taken-alice", "alice", keys["alice"],
       {"movements": [["received", u(2480)], ["received", u(396)]], "closing": u(2876)}),
    on(taken, "carol's on the same mint: what waits is kept in two parts, and one of them is below zero", "taken-carol", "carol", keys["carol"],
       {"movements": [["received", u(1856.4975)]], "closing": u(1856.4975)}),
    owner_case("alice's month, a payment still pending at the end", "alice", "alice", keys["alice"],
               {"movements": [["received", u(2500)], ["received", u(400)], ["received", u(77.77)]], "references": ["", "for invoice A-77", ""], "closing": u(2977.77)}),
    owner_case("the company's second account, paid from its first", "second", "second", keys["company"],
               {"movements": [["from own account", u(250)]], "closing": u(250)}),
    owner_case("carol's, whose payer put another proof where the payment's was", "carol", "carol", keys["carol"],
               {"movements": [["received", u(1875.25)], ["received", u(12.34)]], "closing": u(1887.59)}),
    owner_case("alice's keys, under the company's grant", "alice-on-company", "company", keys["alice"], {"error": "material-refused"}),
    owner_case("the company's wallet keypair, which can sign", "wallet", "company", wallet, {"error": "material-refused"}),
    owner_case("an auditor key, under an owner's grant", "auditor-as-owner", "company", keys["A"], {"error": "material-refused"}),
    auditor_case("auditor A, the company's account, before the rotation", "A-company", keys["A"],
                 {"movements": company, "references": said(company), "closing": u(88108.81)}, account="company", to=rotated),
    auditor_case("auditor A, every account, through the rotation: stopped there", "A-all", keys["A"], {"movements": everyone, "references": said(everyone), "problems": 1}),
    auditor_case("auditor B, every account, from the rotation", "B-after", keys["B"], {"movements": after}, frm=rotated),
    auditor_case("auditor B, every account, from before the rotation: begins late", "B-all", keys["B"], {"movements": [["public to private", u(5)], *after], "problems": 1}),     # a deposit is for all to read
    auditor_case("auditor A, from the rotation: none of what came after", "A-after", keys["A"], {"movements": [], "problems": 1}, frm=rotated),
    # the customer deposited (public: B reads it), then paid the company in a transfer B cannot read, then did nothing:
    # its balance is not known to B, and must not be stated: the deposit alone is not it
    auditor_case("auditor B, the customer's account, from the rotation: a balance it cannot know is not stated", "B-customer", keys["B"],
                 {"movements": [], "balances": 0}, account="customer", frm=rotated),
    auditor_case("auditor A, a period wholly after its time as auditor", "A-later", keys["A"], {"movements": [], "problems": 1}, frm=rotated + 30),
    auditor_case("a key that was never the mint's auditor", "C", keys["C"], {"error": "material-refused"}),
    auditor_case("the company's keys, under an auditor's grant", "owner-as-auditor", keys["company"], {"error": "material-refused"}),
]
out = os.path.join(OUT, "conformance-case.json")
json.dump({"version": "conformance-case/0", "adapter": "solana", "cases": cases}, open(out, "w"), indent=2)
print(f"{len(cases)} cases written: {out}")
