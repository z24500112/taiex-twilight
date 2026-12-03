"""Extract exact exchange ratios from the site's saved official notices."""
import json
import re
from fractions import Fraction
from pathlib import Path

root = Path(__file__).resolve().parents[1]
notices = json.loads((root / "reports/20261107-corporate-action-details.json").read_text(encoding="utf-8"))
halts = json.loads((root / "reports/20261107-split-halts-plan.json").read_text(encoding="utf-8"))
found = {}
for halt in halts["events"]:
    notice = notices[halt["source_key"].rsplit(":", 1)[0]]
    body = halt["evidence"]["announcement"]
    exchange = notice["market"].upper()
    units = re.search(r"分割後受益權單位數[：:]反?分割前受益權單位數[=＝]\s*(\d+)[：:](\d+)", body)
    # For a pure par-value change, the old/new par values are exact terms.
    # Confirm the resulting ratio independently against the issued share counts.
    par = re.search(r"變更前股票?面額(?:為)?每股([\d.]+)元[^。]*?普通股(?:股票)?[為]?([\d,]+)股[^。]*?變更後股票?面額(?:為)?每股([\d.]+)元[^。]*?普通股(?:股票)?[為]?([\d,]+)股", body)
    shares = re.search(r"每([\d,]+)股換發新股票([\d,]+)股", body)
    twsepar = re.search(r"股票面額由每股新[臺台]幣([\d.]+)元變更為新[臺台]幣([\d.]+)元",body)
    if units:
        ratio = Fraction(int(units[1]), int(units[2]))
    elif par:
        ratio = Fraction(par[1]) / Fraction(par[3])
        if ratio != Fraction(int(par[4].replace(",", "")), int(par[2].replace(",", ""))):
            continue
    elif shares:
        ratio = Fraction(int(shares[2].replace(",", "")), int(shares[1].replace(",", "")))
    elif twsepar and "換發新股票" in body:
        ratio = Fraction(twsepar[1]) / Fraction(twsepar[2])
    else:
        continue
    year, month, day = map(int, re.findall(r"\d+", notice["row"][1]))
    published = f"{year+1911:04d}-{month:02d}-{day:02d}"
    key = exchange + ":" + halt["symbol"], halt["resume_date"]
    if published >= key[1]:
        continue
    previous = found.get(key)
    if previous and Fraction(previous["numerator"],previous["denominator"]) != ratio:
        raise ValueError(f"Conflicting official ratios for {key}")
    if not previous or published < previous["published"]:
        found[key] = dict(symbol=key[0], date=key[1], numerator=ratio.numerator, denominator=ratio.denominator,
                          published=published, source=notice["url"])
# The next ETF split is after the archived exchange notice collection above.
# Fubon's final notice specifies five new units for each old unit.
key = "TWSE:00662", "2026-11-17"
found[key] = dict(symbol=key[0], date=key[1], numerator=5, denominator=1, published="2026-11-16",
                  source="https://www.twse.com.tw/zh/ETFortune/announcement?company=A00010&date=20261116&fund=00662&seq=1&type=all")
target = root / "internal/httpapi/pine_split_notices.json"
target.write_text(json.dumps([found[key] for key in sorted(found)], ensure_ascii=False, indent=2)+"\n",encoding="utf-8")
print(len(found), "sourced split ratios")
