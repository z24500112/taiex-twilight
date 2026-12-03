"""Rebuild verified daily non-block share counts for Taiwan Pine charts.

Use --collect to fetch the public exchange reports, then --write to regenerate
the compact API input. To add one exchange day, use --collect-market-day
YYYY-MM-DD --write. Without flags, check all artifacts offline.
"""
import argparse
import gzip
import hashlib
import json
import time
from collections import Counter
from datetime import date as Date
from pathlib import Path
from urllib.parse import urlencode
from urllib.error import HTTPError, URLError
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
ARCHIVE = ROOT / "testdata/pine-official-twse-block-history-202108-202111.json.gz"
LATEST_ARCHIVE = ROOT / "testdata/pine-official-twse-block-history-20261126.json.gz"
ETF_ARCHIVE = ROOT / "testdata/pine-official-twse-00981a-volume-20261127.json.gz"
ETF_DATES = {"20260430", "20260508", "20260515", "20260605", "20260612", "20260626", "20261126"}
FACTS = ROOT / "internal/httpapi/pine_twse_block_history.json"
MARKET_FACTS = ROOT / "internal/httpapi/pine_exchange_block_days.json.gz"
BASE = "https://www.twse.com.tw/rwd/zh/"
SYMBOL = "2330"
MONTHS = ["202108", "202109", "202110", "202111"]


def url(report, **params):
    return BASE + report + "?" + urlencode({**params, "response": "json"})


def table(reports, address, expected):
    response = reports[address]
    for key, value in {"stat": "OK", **expected}.items():
        if response.get(key) != value:
            raise ValueError(f"{address}: unexpected {key}: {response.get(key)}")
    return response["data"]


def shares(s):
    n = int(s.replace(",", ""))
    if n < 0:
        raise ValueError(f"negative share count {s}")
    return n


def annual_single_shares(reports, symbol, year):
    annual = url("block/BFIAUU_sd", date=year + "0101", stockNo=symbol)
    rows = table(reports, annual, {"date": int(year), "stockNo": symbol,
                 "fields": ["日期", "交易別", "成交股數", "成交金額", "最高價", "最低價", "加權平均價"]})
    if (len(rows) != reports[annual]["total"] or rows[-1][0] != "總計"
            or sum(shares(r[2]) for r in rows[:-1]) != shares(rows[-1][2])):
        raise ValueError("incomplete single-security report")
    single = Counter()
    for date, _, quantity, *_ in rows[:-1]:
        single[date.replace("/", "")] += shares(quantity)
    return single


def daily_singles_by_symbol(reports, date):
    address = url("block/BFIAUU", date=date, selectType="S")
    rows = table(reports, address, {"date": date, "selectType": "S",
                 "fields": ["證券代號", "證券名稱", "交易別", "成交價", "成交股數", "成交金額"]})
    if not rows or rows[-1][0] != "總計" or sum(shares(r[4]) for r in rows[:-1]) != shares(rows[-1][4]):
        raise ValueError(f"incomplete single-security daily report: {address}")
    counts = Counter()
    for row in rows[:-1]:
        counts[row[0]] += shares(row[4])
    return counts


def daily_baskets(reports, date):
    day = url("block/BFIAUU", date=date, selectType="M")
    baskets = table(reports, day, {"date": date, "selectType": "M",
                   "fields": ["序號", "資料內容", "交易別", "股票種數", "成交總股數", "成交總金額"]})
    basket_shares = Counter()
    if baskets:
        if baskets[-1][0] != "總計" or sum(shares(r[4]) for r in baskets[:-1]) != shares(baskets[-1][4]):
            raise ValueError(f"incomplete basket list: {day}")
        seen = set()
        for _, params, _, size, total, _ in baskets[:-1]:
            if set(params) != {"sub", "stockType", "buyNo", "date"} or params["date"] != date:
                raise ValueError(f"invalid basket identity: {params}")
            link = url("block/BFIAUU", **params)
            if link in seen:
                raise ValueError(f"duplicate basket {link}")
            seen.add(link)
            detail = table(reports, link, {"date": date, "buyNo": params["buyNo"], "stockType": params["stockType"],
                           "fields": ["證券代號", "證券名稱", "成交價", "成交量", "成交值"]})
            if (not detail or detail[-1][0] != "總計" or len(detail) - 1 != int(size)
                    or len({r[0] for r in detail[:-1]}) != int(size)
                    or sum(shares(r[3]) for r in detail[:-1]) != shares(total) or shares(detail[-1][3]) != shares(total)):
                raise ValueError(f"incomplete basket components: {link}")
            for r in detail[:-1]:
                basket_shares[r[0]] += shares(r[3])
    return basket_shares


def verified_facts(reports, months, day_filter=None, symbol=SYMBOL, daily_singles=False):
    year = months[0][:4]
    if any(month[:4] != year for month in months):
        raise ValueError("a single-security report covers one calendar year")
    annual = None if daily_singles else annual_single_shares(reports, symbol, year)
    facts = {}
    for month in months:
        monthly = url("afterTrading/STOCK_DAY", date=month + "01", stockNo=symbol)
        prices = table(reports, monthly, {"date": month + "01"})
        if reports[monthly]["fields"][:2] != ["日期", "成交股數"] or symbol not in reports[monthly]["title"].split() or len(prices) < 15:
            raise ValueError(f"unexpected daily price report: {monthly}")
        for row in prices:
            roc, mm, dd = row[0].split("/")
            date = str(int(roc) + 1911) + mm + dd
            if date[:6] != month or date in facts:
                raise ValueError(f"unexpected stock day {date}")
            if day_filter is not None and date not in day_filter:
                continue
            basket_shares = daily_baskets(reports, date)[symbol]
            total = shares(row[1])
            single = daily_singles_by_symbol(reports, date)[symbol] if daily_singles else annual[date]
            if single + basket_shares > total:
                raise ValueError(f"block volume exceeds the day's total: {date}")
            facts[date] = {"date": f"{date[:4]}-{mm}-{dd}", "total": total, "single": single, "basket": basket_shares}
    if day_filter is not None and set(facts) != day_filter:
        raise ValueError("missing requested stock day")
    return list(facts.values())


class ExchangeReports(dict):
    def __missing__(self, address):
        cache = ROOT / "tmp/pine-twse-block-history"
        cache.mkdir(parents=True, exist_ok=True)
        file = cache / (hashlib.sha256(address.encode()).hexdigest() + ".json")
        if file.exists():
            result = json.loads(file.read_bytes())
        else:
            for retry in range(3):
                time.sleep(2 if retry == 0 else 60)
                try:
                    with urlopen(address, timeout=30) as response:
                        result = json.load(response)
                    break
                except (URLError, TimeoutError) as error:
                    if retry == 2 or isinstance(error, HTTPError) and error.code not in (307, 429, 500, 502, 503, 504):
                        raise RuntimeError(f"cannot retrieve {address}: {error}") from error
            if result.get("stat") == "OK":
                file.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        self[address] = result
        return result


def tpex_tables(reports, path, day):
    address = "https://www.tpex.org.tw/www/zh-tw/" + path + "?" + urlencode({
        "date": day.strftime("%Y/%m/%d"), "response": "json"})
    response = reports[address]
    if response.get("stat") != "ok" or response.get("date") != day.strftime("%Y%m%d"):
        raise ValueError(f"unexpected response for {address}")
    for t in response["tables"]:
        if len(t["data"]) != t["totalCount"]:
            raise ValueError(f"incomplete {t['title']} for {day}")
    return response["tables"]


def tpex_market_day(reports, day):
    roc = f"{day.year-1911:03}/{day:%m/%d}"
    stats, = tpex_tables(reports, "blockTrade/dailyStat", day)
    prints, = tpex_tables(reports, "blockTrade/quote", day)
    if (stats["date"] != roc[:-3] or prints["date"] != roc
            or stats["fields"][:4] != ["成交日期", "類別", "成交筆數", "成交股數"]
            or stats["fields"][5] != "成交金額(元)"
            or prints["fields"][:7] != ["交易型態", "交割期別", "代號", "名稱", "成交價格(元)", "成交股數", "成交值(元)"]):
        raise ValueError("unexpected TPEx block trade date, fields or units")
    expected = {}
    for date, group, count, quantity, _, value, _ in stats["data"]:
        if date != roc.replace("/", ""):
            continue
        if group in expected:
            raise ValueError("duplicate TPEx daily category")
        expected[group] = [shares(count), shares(quantity), shares(value)]
    groups = {f"{kind}交易-{shape}型" for kind in ("配對", "逐筆") for shape in ("單一", "組合")}
    if expected.keys() != groups:
        raise ValueError("missing TPEx block trade categories")
    observed = {g: [0, 0, 0] for g in groups}
    single = Counter()
    for group, _, symbol, _, _, qty, value, _ in prints["data"]:
        if not group.endswith("-單一型"):
            raise ValueError("TPEx basket components require a separate dated report")
        counts = observed[group]
        counts[0] += 1
        counts[1] += shares(qty)
        counts[2] += shares(value)
        single[symbol] += shares(qty)
    if observed != expected:
        raise ValueError("TPEx block prints disagree with daily category totals")
    quotes, = [t for t in tpex_tables(reports, "afterTrading/dailyQuotes", day) if t["title"] == "上櫃股票行情"]
    if quotes["date"] != roc or quotes["fields"][0] != "代號" or quotes["fields"][8] != "成交股數":
        raise ValueError("unexpected TPEx daily quote fields or date")
    return quotes["data"], 8, single, Counter()


def market_day(reports, day):
    date = day.strftime("%Y%m%d")
    address = url("afterTrading/MI_INDEX", date=date, type="ALLBUT0999")
    quote = reports[address]
    if quote["stat"] != "OK" or quote["date"] != date or quote["type"] != "ALLBUT0999":
        raise ValueError("unexpected TWSE daily quote report")
    price_table, = [t for t in quote["tables"] if t.get("fields", [])[:3] == ["證券代號", "證券名稱", "成交股數"]]
    venues = {"tpex": tpex_market_day(reports, day),
              "twse": (price_table["data"], 2, daily_singles_by_symbol(reports, date), daily_baskets(reports, date))}
    facts = {}
    for market, (rows, index, single, basket) in venues.items():
        seen = set()
        for row in rows:
            symbol, total = row[0], shares(row[index])
            if not symbol or symbol in seen or single[symbol] + basket[symbol] > total:
                raise ValueError(f"invalid {market} daily volume for {symbol} on {day}")
            seen.add(symbol)
            facts.setdefault(symbol, []).append(dict(market=market, date=day.isoformat(), total=total,
                                                    single=single[symbol], basket=basket[symbol]))
    return facts


def rebuild_market_days(collect, write):
    all_facts = {}
    for archive in sorted((ROOT / "testdata").glob("pine-official-taiwan-block-day-????????.json.gz")):
        day = Date.fromisoformat(archive.name.split("-")[-1][:8])
        reports = ExchangeReports() if collect else json.loads(gzip.decompress(archive.read_bytes()))
        for symbol, rows in market_day(reports, day).items():
            all_facts.setdefault(symbol, []).extend(rows)
        if collect:
            archive.write_bytes(gzip.compress(json.dumps(reports, ensure_ascii=False).encode(), mtime=0))
    if not all_facts:
        raise ValueError("missing official exchange day reports")
    if write:
        data = json.dumps(all_facts, sort_keys=True, separators=(",", ":")).encode()
        MARKET_FACTS.write_bytes(gzip.compress(data, mtime=0))
    if json.loads(gzip.decompress(MARKET_FACTS.read_bytes())) != all_facts:
        raise ValueError("stored exchange days differ from official reports")
    return sum(map(len, all_facts.values()))


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--collect", action="store_true")
    args.add_argument("--write", action="store_true")
    args.add_argument("--collect-market-day", type=Date.fromisoformat, metavar="YYYY-MM-DD")
    options = args.parse_args()
    if options.collect_market_day:
        day = options.collect_market_day
        reports = ExchangeReports()
        market_day(reports, day)
        archive = ROOT / f"testdata/pine-official-taiwan-block-day-{day:%Y%m%d}.json.gz"
        archive.write_bytes(gzip.compress(json.dumps(reports, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0))
        print(f"{len(reports)} verified reports for {day}")
        if options.write:
            print(f"{rebuild_market_days(False, True)} exchange symbol-days")
        raise SystemExit(0)
    facts = {}
    report_count = 0
    sources = [(SYMBOL, ARCHIVE, MONTHS, None, False), (SYMBOL, LATEST_ARCHIVE, ["202611"], {"20261126"}, False),
               ("00981A", ETF_ARCHIVE, sorted({d[:6] for d in ETF_DATES}), ETF_DATES, True)]
    for symbol, archive, months, days, daily_singles in sources:
        reports = ExchangeReports() if options.collect else json.loads(gzip.decompress(archive.read_bytes()))
        facts.setdefault(symbol, []).extend(verified_facts(reports, months, days, symbol, daily_singles))
        report_count += len(reports)
        if options.collect:
            archive.write_bytes(gzip.compress(json.dumps(reports, ensure_ascii=False).encode(), mtime=0))
    if options.write:
        FACTS.write_bytes((json.dumps(facts, indent=2) + "\n").encode())
    if json.loads(FACTS.read_bytes()) != facts:
        raise ValueError("stored volume inputs differ from exchange reports")
    print(f"{report_count} exchange reports, {sum(map(len, facts.values()))} symbol-days")
    print(f"{rebuild_market_days(options.collect, options.write)} additional exchange symbol-days")
