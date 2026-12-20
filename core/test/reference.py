"""The same months, worked out by another program in another language, which shares nothing with this library but the published formats:
Python's decimals, its own XML and CSV readers. For each month made by test/months.test.ts it takes the truth the month was made from,
works out what every file must say, and compares it with what `cbooks books` wrote.
    python3 -I test/reference.py <folder> [round]"""
import csv, json, os, re, sys
import xml.etree.ElementTree as ET
from decimal import ROUND_HALF_EVEN, Decimal, getcontext

getcontext().prec = 120
folder, places = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else None
NS, LAST = {"c": "urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"}, "2026-12-31T23:59:59Z"
told, done = [], 0


def said(month, what, ok, detail=""):
    if not ok: told.append(f"{month}: {what} {detail}")


def whole(text): return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")       # half a character, as no file can hold it


def rounded(x): return x if places is None else x.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_EVEN)


for month in sorted(os.listdir(folder)):
    here, made = os.path.join(folder, month), os.path.join(folder, month, "made")
    if not os.path.isdir(made): continue
    t = json.load(open(os.path.join(here, "truth.json")))
    unit = Decimal(1).scaleb(-t["decimals"])
    opening, moves = Decimal(t["opening"]) * unit, [(Decimal(m["amount"]) * unit, m) for m in t["moves"]]
    closing, paid = opening + sum((a for a, _ in moves), Decimal(0)), [(a, m) for a, m in moves if a != 0]

    # the ledger: a row for each movement, the balance after it, and nothing in it a spreadsheet would run
    rows, held = list(csv.DictReader(open(os.path.join(made, "ledger.csv"), newline=""))), opening
    said(month, "ledger rows", len(rows) == len(moves), f"{len(rows)} for {len(moves)}")
    for row, (a, m) in zip(rows, moves):
        held += a
        said(month, "ledger amount", Decimal(row["amount"]) == a and Decimal(row["balance_after"]) == held, f"{row['amount']} for {a}")
        said(month, "ledger party", row["party"].lstrip("'") == whole(m["party"]) and not re.match(r"[=+\-@]", row["party"]), repr(row["party"]))

    # the journal: two lines for each movement that moved anything, debit and credit, on the right sides
    lines = list(csv.DictReader(open(os.path.join(made, "journal.csv"), newline="")))
    said(month, "journal lines", len(lines) == 2 * len(paid), f"{len(lines)} for {len(paid)}")
    for n, (a, m) in enumerate(paid):
        d, c = lines[2 * n], lines[2 * n + 1]
        said(month, "journal amounts", Decimal(d["debit"]) == abs(a) == Decimal(c["credit"]) and not d["credit"] and not c["debit"], f"{d} {c}")
        said(month, "journal sides", (d if a > 0 else c)["account"].startswith("Stablecoin") and not (c if a > 0 else d)["account"].startswith("Stablecoin"), f"{a}: {d['account']}, {c['account']}")
        said(month, "journal date", d["date"] == c["date"] == m["time"][:10], d["date"])

    # the statements: what rounding leaves over is worked out here, and has to be there, in December
    want = [rounded(a) for a, _ in paid]
    over = rounded(closing) - rounded(opening) - sum(want, Decimal(0))
    want = [x for x in want if x != 0] + ([over] if over != 0 else [])
    camt = os.path.join(made, "statement.camt053.xml")
    stmt = ET.parse(camt).getroot().find(".//c:Stmt", NS)
    signed = lambda e: Decimal(e.find("c:Amt", NS).text) * (-1 if e.find("c:CdtDbtInd", NS).text == "DBIT" else 1)
    bal = {b.find(".//c:Cd", NS).text: b for b in stmt.findall("c:Bal", NS)}
    said(month, "camt balances", signed(bal["OPBD"]) == rounded(opening) and signed(bal["CLBD"]) == rounded(closing), f"{signed(bal['CLBD'])} for {rounded(closing)}")
    said(month, "camt closing date", bal["CLBD"].find(".//c:DtTm", NS).text == LAST and stmt.find("c:FrToDt/c:ToDtTm", NS).text == LAST)
    entries = stmt.findall("c:Ntry", NS)
    said(month, "camt entries", [signed(e) for e in entries] == want, f"{[str(signed(e)) for e in entries][:6]} for {[str(x) for x in want][:6]}")
    said(month, "camt dates", all("2026-12-01T00:00:00Z" <= e.find("c:BookgDt/c:DtTm", NS).text <= LAST for e in entries))
    o = open(os.path.join(made, "statement.ofx")).read()
    said(month, "ofx entries", [Decimal(x) for x in re.findall(r"<TRNAMT>(-?[\d.]+)", o)] == want)
    said(month, "ofx balance", Decimal(re.search(r"<BALAMT>(-?[\d.]+)", o).group(1)) == rounded(closing) and "<DTASOF>20261231235959" in o)
    said(month, "ofx ids", len(set(re.findall(r"<FITID>(\w+)", o))) == len(want) and set(re.findall(r"<FITID>(\w+)", o)) == {e.find("c:NtryRef", NS).text for e in entries})
    done += 1
for x in told[:20]: print("FAIL ", x)
print(f"{done} months worked out apart from this library{'' if places is None else f', to {places} places'}: {'every figure the same' if not told else f'{len(told)} differences'}")
sys.exit(1 if told or not done else 0)
