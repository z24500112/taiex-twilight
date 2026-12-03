"""Collect approved financial announcements from the public MOPS history form."""

import argparse
import calendar
from datetime import date
from html import unescape
from pathlib import Path
import json
import re
from time import sleep
from urllib.parse import urlencode
from urllib.request import Request, urlopen


HISTORY = "https://mopsov.twse.com.tw/mops/web/t05st01"
ENDPOINT = "https://mopsov.twse.com.tw/mops/web/ajax_t05st01"
ISSUERS = {"2317": ("TWSE", "sii"), "6488": ("TPEX", "otc")}
INCOME_LABELS = {
    "Revenue": "營業收入",
    "GrossProfit": "營業毛利",
    "OperatingIncome": "營業利益",
    "PreTaxIncome": "稅前淨利",
    "EquityAttributableToOwnersOfParent": "歸屬於?母公司業主",
}
BALANCE_LABELS = {
    "TotalAssets": "總資產",
    "Liabilities": "總負債",
    "EquityAttributableToOwnersOfParent": "歸屬於?母公司業主之權益",
}


def text(html):
    return unescape(re.sub(r"<[^>]*>", "", html)).strip()


def gregorian(value):
    year, month, day = map(int, value.split("/"))
    return date(year + 1911, month, day)


def public_form(cache, filename, form):
    file = cache / filename
    if not file.exists():
        request = Request(ENDPOINT, data=urlencode(form).encode("ascii"), headers={"Referer": HISTORY})
        with urlopen(request, timeout=22) as response:
            raw = response.read()
        body = raw.decode("utf-8")
        if "FOR SECURITY REASONS" in body or "captcha" in body.lower():
            raise ValueError("MOPS denied the query. Check the public history form.")
        file.write_bytes(raw)
        sleep(0.35)
    return file.read_text(encoding="utf-8")


def approvals(html, symbol, market_kind):
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", html, re.S | re.I):
        cells = [text(value) for value in re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.S | re.I)]
        if len(cells) != 6 or cells[0] != symbol:
            continue
        _, _, roc_date, spoke, subject, _ = cells
        if not re.search(r"通過.*合併財(?:務報告|報)", subject, re.S) or re.search(r"更正|補正|修正|補充", subject):
            continue
        recorded = dict(re.findall(r"t05st01_fm\.(seq_no|spoke_time|spoke_date|co_id|TYPEK)\.value='([^']+)'", row))
        published = gregorian(roc_date)
        assert recorded["spoke_date"] == published.strftime("%Y%m%d")
        assert recorded["spoke_time"] == spoke.replace(":", "")
        assert recorded["co_id"] == symbol and recorded["TYPEK"] == market_kind
        yield published, spoke, subject, recorded


def amounts(body, labels, prefix):
    found = {}
    for key, label in labels.items():
        value, = re.findall(r"(?m)^\d+\.\s*" + prefix + label + r"[^:\n]*[（(](?:仟|千)元[）)]\s*[:：]\s*([\d,\-]+)\s*$", body)
        found[key] = int(value.replace(",", ""))
    return found


def collect(cache, first, last):
    records = {}
    for symbol, (market, market_kind) in ISSUERS.items():
        for roc_year in range(first - 1911, last.year - 1910):
            listing = public_form(cache, f"{symbol}-{roc_year}.html", {
                "step": "1", "firstin": "1", "off": "1", "queryName": "co_id", "inpuType": "co_id",
                "TYPEK": "all", "co_id": symbol, "year": str(roc_year), "month": "",
            })
            for published, spoke, subject, identifiers in approvals(listing, symbol, market_kind):
                form = {
                    "firstin": "true", "b_date": "", "e_date": "", "year": str(roc_year),
                    "month": f"{published.month:02d}", "type": "", "MEETING_STEP": "", "MODEL": "",
                    "ITEM": "", "step": "2", "off": "1", **identifiers,
                }
                filename = f"{symbol}-{published.isoformat()}-{identifiers['seq_no']}.html"
                detail = public_form(cache, filename, form)
                assert text(detail).count(subject) == 1, filename
                assert spoke in detail, filename
                body, = [text(row) for row in re.findall(r"<pre\b[^>]*>(.*?)</pre>", detail, re.S | re.I)
                         if "起訖日期" in row and "累計至本期止" in row]
                start, end = map(gregorian, re.search(r"(\d{3}/\d{1,2}/\d{1,2})\s*~\s*(\d{3}/\d{1,2}/\d{1,2})", body).groups())
                if end.year < first or end > last:
                    continue
                assert start == date(end.year, 1, 1)
                assert end.month in (3, 6, 9, 12) and end.day == calendar.monthrange(end.year, end.month)[1] and end < published
                stamp = f"{published}T{spoke}+08:00"
                key = (symbol, end)
                record = {
                    "symbol": symbol, "market": market, "period": end.isoformat(), "published_at": stamp,
                    "report_start": start.isoformat(), "source": HISTORY,
                    "mops_serial": identifiers["seq_no"], "mops_market": market_kind,
                    "income_ytd_thousands_twd": amounts(body, INCOME_LABELS, "1月1日累計至本期止"),
                    "balance_thousands_twd": amounts(body, BALANCE_LABELS, "期末"),
                }
                assert key not in records or records[key] == record, f"Conflicting announcements for {key}"
                records[key] = record

    for (symbol, end), record in sorted(records.items()):
        current = record["income_ytd_thousands_twd"]
        prior_month = end.month - 3
        prior = records.get((symbol, date(end.year, prior_month, calendar.monthrange(end.year, prior_month)[1]))) if prior_month else None
        if prior_month == 0 or prior:
            if prior:
                assert prior["published_at"] < record["published_at"]
            previous = prior["income_ytd_thousands_twd"] if prior else {}
            quarter = {field: value - previous.get(field, 0) for field, value in current.items()}
            quarter["TotalNonoperatingIncomeAndExpense"] = quarter["PreTaxIncome"] - quarter["OperatingIncome"]
            quarter["CostOfGoodsSold"] = quarter["Revenue"] - quarter["GrossProfit"]
            quarter["OperatingExpenses"] = quarter["GrossProfit"] - quarter["OperatingIncome"]
            record["thousands_twd"] = quarter
        balance = record["balance_thousands_twd"]
        balance["Equity"] = balance["TotalAssets"] - balance["Liabilities"]
        balance["NoncontrollingInterests"] = balance["Equity"] - balance["EquityAttributableToOwnersOfParent"]
        balance["TotalLiabilitiesEquity"] = balance["TotalAssets"]
    return [records[key] for key in sorted(records)]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--first-year", type=int, default=2022)
    parser.add_argument("--last-quarter", type=date.fromisoformat, default=date(2026, 9, 30))
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    records = collect(args.cache, args.first_year, args.last_quarter)
    assert all(any(row["symbol"] == symbol for row in records) for symbol in ISSUERS)
    sources = {}
    for symbol, (market, _) in ISSUERS.items():
        selected = [row for row in records if row["symbol"] == symbol]
        sources[f"{market}:{symbol}"] = selected
        print(symbol, len(selected), selected[0]["period"], selected[-1]["period"])
    args.output.write_text(json.dumps(sources, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
