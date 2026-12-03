"""Reproduce the 2026-11-04 main20 gap audit from saved source evidence.

No database writes or upstream requests. Run after report-main.ps1 and the saved
before/after audit snapshots. Unknown or contradictory evidence fails the report.
"""
from collections import Counter
from datetime import datetime, timedelta, timezone
from html import escape
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent.parent
REPORTS = ROOT / "reports"
DATE = "2026-11-04"


def read(name):
    return json.loads((REPORTS / name).read_text(encoding="utf-8-sig"))


def roc(value):
    parts = re.findall(r"\d+", value)
    if len(parts) == 1:
        value = parts[0]
        parts = [value[:-4], value[-4:-2], value[-2:]]
    year, month, day = map(int, parts)
    return f"{year + 1911:04d}-{month:02d}-{day:02d}"


baseline = read("main-gaps-20261104-baseline.json")
current = read("main-indicators.json")
before = {x["symbol"]: x for x in read("main-gap-audit-before.json")}
after = {x["symbol"]: x for x in read("main-gap-audit-after.json")}
original = {x["symbol"]: x for x in baseline["gaps"]}
lifecycle = {x["symbol"]: x for x in read("main-lifecycle-evidence.json")}
assert len(original) == len(before) == len(after) == 325
assert baseline["date"] == current["date"] == DATE

suspensions = {}
for row in read("tpex-reductions.json")["tables"][0]["data"]:
    symbol = row[1]
    if symbol not in original:
        continue
    stop = roc(re.search(r"停止買賣日期:</th><td>([^<]+)", row[10])[1])
    resume = roc(row[0])
    suspensions[symbol] = dict(
        stop=stop, resume=resume, reason="減資換發股票停止買賣",
        source="櫃買中心減資恢復買賣資料",
        url="https://www.tpex.org.tw/zh-tw/announce/market/reduction/reference.html",
        evidence_file="tpex-reductions.json",
    )
for row in read("tpex-decap.json")["tables"][0]["data"]:
    if row[0] in original:
        suspensions[row[0]] = dict(
            stop=roc(row[2]), resume=roc(row[6]), reason="減資換發股票停止買賣",
            source="櫃買中心減資預告", evidence_file="tpex-decap.json",
            url="https://www.tpex.org.tw/zh-tw/announce/market/reduction.html",
        )
for row in read("twse-reductions.json")["data"]:
    match = re.search(r"代號：(\d+)", row[3])
    if not match or match[1] not in original:
        continue
    symbol = match[1]
    detail = read(f"twse-reduction-{symbol}.json")["data"][0][5]
    stop = roc(re.search(r"舊股票停止在市場買賣日期：自(\d+年\d+月\d+日)", detail)[1])
    resume = roc(re.search(r"新股票上市開始買賣暨舊股票終止上市日期：(\d+年\d+月\d+日)", detail)[1])
    suspensions[symbol] = dict(
        stop=stop, resume=resume, reason="減資換發股票停止買賣",
        source="證交所減資公告", evidence_file=f"twse-reduction-{symbol}.json",
        url="https://www.twse.com.tw/zh/announcement/announcement/detail.html?" + row[4],
    )
twse_stop = next(x for x in read("twse-stopped.json")["tables"][0]["data"] if x[0] == "1589")
suspensions["1589"] = dict(
    stop=roc(twse_stop[4]), resume=None, reason="財報申報及財務事項停止買賣",
    source="證交所停止買賣名單", evidence_file="twse-stopped.json",
    url="https://www.twse.com.tw/zh/listed/violations/stop.html",
)
cmode = next(x for x in read("tpex_cmode.json") if x.get("SecuritiesCompanyCode") == "4804" or x.get("SecuritiesCode") == "4804")
assert cmode["SuspensionOfTrading"] == "Ｙ"
suspensions["4804"] = dict(
    stop=None, resume=None, reason="櫃買中心列為停止買賣；恢復日未定",
    source="櫃買中心變更交易／停止交易名單", evidence_file="tpex_cmode.json",
    url="https://www.tpex.org.tw/openapi/v1/tpex_cmode",
)
assert len(suspensions) == 18

items = []
for symbol in sorted(original):
    old, new, gap = before[symbol], after[symbol], original[symbol]
    metrics, ev = new.get("metrics") or {}, new.get("evidence") or {}
    item = dict(
        symbol=symbol, name=new["name"], market=new["market"],
        original_price_days=gap["price_days"], original_broker_days=gap["broker_days"],
        original_missing_dates=[d["date"] for d in old["gaps"]],
        main10_pct=None if metrics.get("m10") is None else round(metrics["m10"] * 100, 6),
        main20_pct=None if metrics.get("m20") is None else round(metrics["m20"] * 100, 6),
        revision=new.get("revision"), calculated_at=new.get("calculated_at"),
        algorithm_version=ev.get("algorithm_version"),
    )
    if new["delisted_on"] and new["delisted_on"] < DATE:
        item.update(category="terminated", reason="已終止上市／上櫃／興櫃交易", effective_date=new["delisted_on"],
                    action="已修正終止交易日並排除當期主力缺口統計；保留原始歷史。")
        if symbol in lifecycle:
            proof = lifecycle[symbol]
            assert proof["event"] == "delisting" and proof["date"] == new["delisted_on"]
            item.update(source="櫃買中心終止興櫃公告", url=proof["url"], evidence_file="main-lifecycle-evidence.json")
        else:
            assert any(x["date"] == new["delisted_on"] for x in old["delisting"])
            item.update(source="FinMind TaiwanStockDelisting 原始資料", evidence_file="main-gap-audit-before.json",
                        url="https://finmind.github.io/tutor/TaiwanMarket/Technical/#taiwanstockdelisting")
    elif metrics.get("m20") is not None:
        assert gap["price_days"] == 20 and gap["broker_days"] < 20
        confirmed_dates = []
        for day in old["gaps"]:
            assert day["volume"] == day["amount"] == 0 and day["price_source"] == "finmind"
            assert any(r.get("stock_id") == symbol and r.get("date") == day["date"] and
                       all(r.get(k) == 0 for k in ("Trading_Volume", "Trading_money", "Trading_turnover"))
                       for r in day["price_raw"])
            confirmed_dates.append(day["date"])
        assert confirmed_dates == ev["confirmed_no_trade_dates"]
        item.update(category="recalculated", reason="原始成交股數、金額、筆數皆為零，未產生主力分點資料",
                    action="依原始行情證據推導當日主力淨買超為零；已完成主10／主20與 SOP 重算。",
                    confirmed_no_trade_dates=confirmed_dates, source="本機 FinMind 原始日行情（三項零值）",
                    evidence_file="main-gap-audit-before.json",
                    url="https://finmind.github.io/tutor/TaiwanMarket/Technical/#taiwanstockprice")
    elif symbol in lifecycle and lifecycle[symbol]["event"] == "listing":
        proof = lifecycle[symbol]
        assert new["listed_on"] == proof["date"]
        assert all(d["date"] < proof["date"] for d in old["gaps"])
        item.update(category="new_listing", reason="新掛牌，尚未累積滿 20 個市場交易日", effective_date=proof["date"],
                    action="已補官方掛牌日期；待後續交易日資料入庫後自動重算。", source="櫃買中心興櫃公司基本資料",
                    url=proof["url"], evidence_file="main-lifecycle-evidence.json")
    else:
        proof = suspensions[symbol]  # Unknown causes must not silently become suspensions.
        if proof["stop"]:
            assert all(d["date"] >= proof["stop"] for d in old["gaps"])
        if proof["resume"]:
            assert all(d["date"] < proof["resume"] for d in old["gaps"])
        item.update(category="suspended", **proof,
                    action="保留停止交易日期的行情缺口；不補假 K 棒。恢復交易並累積完整窗口後自動重算。")
    items.append(item)

counts = dict(Counter(x["category"] for x in items))
assert counts == dict(recalculated=156, terminated=135, new_listing=16, suspended=18)
assert sum(len(x.get("confirmed_no_trade_dates", [])) for x in items) == 515
assert current["summary"]["main20_current"] - baseline["summary"]["main20_current"] == 156
assert len(current["gaps"]) == 34

report = dict(
    generated_at=datetime.now(timezone(timedelta(hours=8))).isoformat(), analysis_date=DATE,
    window_from=baseline["window_from"], window_days=20, original_gaps=325, categories=counts,
    confirmed_no_trade_stock_days=515, before_summary=baseline["summary"], after_summary=current["summary"],
    notes=[
        "本報告核對 2026-11-04 主20缺口，不代表五年行情或其他 SOP 必要欄位已全部齊全。",
        "515 筆零成交推導使用已下載的原始資料，沒有捏造 FinMind 分點紀錄；所有推導均可因來源修訂而撤回。",
        "主10／主20＝同期每日前15大買超分點股數減前15大賣超分點股數的總和／同期成交股數總和。",
        "停止交易日期仍算市場交易日，不跳過停牌窗口；新掛牌前的日期不補零。",
        "正式日行情、主力資料、原始零成交證據修訂皆會排入持久化重算佇列，完成後刷新快取。",
    ], items=items,
)
(REPORTS / "main-gap-resolution-20261104.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

labels = dict(recalculated="已重算", terminated="已終止交易", new_listing="新掛牌不足20日", suspended="窗口包含停止交易")
markets = dict(twse="上市", tpex="上櫃", emerging="興櫃")
rows = []
for item in items:
    dates = "、".join(item["original_missing_dates"])
    evidence = f'<a href="{escape(item["url"], quote=True)}" target="_blank" rel="noopener">{escape(item["source"])}</a>'
    context = ""
    if item.get("effective_date"):
        context = "生效日 " + item["effective_date"]
    elif item["category"] == "suspended":
        context = "停止日 " + (item.get("stop") or "本報告未取得") + "；恢復日 " + (item.get("resume") or "未定")
    else:
        context = f'確認零成交 {len(item.get("confirmed_no_trade_dates", []))} 日'
    def pct(key):
        return "—" if item[key] is None else f'{item[key]:.4f}%'
    rows.append(f'''<tr data-category="{item['category']}">
<td><b>{escape(item['symbol'])} {escape(item['name'])}</b><small>{markets.get(item['market'], item['market'])}</small></td>
<td><span class="badge {item['category']}">{labels[item['category']]}</span><small>{escape(context)}</small></td>
<td>{escape(item['reason'])}<small>{escape(item['action'])}</small>
<details><summary>原缺口 {len(item['original_missing_dates'])} 日與證據</summary><p>{dates}</p>{evidence}<br>
<a href="{item['evidence_file']}">本機原始證據</a><small>行情 {item['original_price_days']}/20 日；原始主力 {item['original_broker_days']}/20 日</small></details></td>
<td class="num">{pct('main10_pct')}<small>主10</small></td><td class="num">{pct('main20_pct')}<small>主20</small></td></tr>''')
html = '''<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>325 檔主力資料缺口查核報告</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#0c1421;color:#e3eaf4;font:15px/1.65 system-ui,"Microsoft JhengHei",sans-serif}main{max-width:1450px;margin:auto;padding:32px 24px}h1{font-size:29px;margin:4px 0 10px}p{margin:10px 0}a{color:#80c7ff}small{display:block;font-size:12px;color:#9fadc3}.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:24px 0}.card{background:#162235;border:1px solid #2b3a50;padding:20px;border-radius:12px}.card strong{display:block;font-size:32px}.card span{color:#acbad0}.toolbar{display:flex;gap:12px;flex-wrap:wrap;margin:24px 0 12px}input,select{font:inherit;padding:9px 12px;background:#172438;border:1px solid #405169;border-radius:6px;color:inherit}table{width:100%;border-collapse:collapse}th,td{text-align:left;border-bottom:1px solid #29364a;padding:14px 12px;vertical-align:top}th{background:#182438;color:#bbc8da}td:nth-child(1){min-width:140px}td:nth-child(2){min-width:185px}.num{white-space:nowrap;text-align:right}.badge{display:inline-block;background:#26354a;padding:2px 8px;border-radius:5px;font-size:13px}.recalculated{background:#113c3b;color:#8ae5d4}details{margin-top:8px;font-size:13px}summary{cursor:pointer;color:#92cfff}.table{overflow:auto}.notes{border-left:3px solid #599cd1;padding-left:16px;color:#b9c7da}footer{margin-top:25px;color:#8799b4}@media(max-width:700px){main{padding:20px 12px}.cards{grid-template-columns:1fr 1fr}.card{padding:12px}h1{font-size:24px}td{padding:10px 8px}}
</style><main><small>本機正式資料查核 · 分析日期 2026-11-04 · 20 日窗口 2026-10-05～2026-11-04</small>
<h1>325 檔主力資料缺口已逐檔釐清</h1><p>156 檔完成重算；135 檔修正為終止交易；剩餘 34 檔因新掛牌或停止交易，保留真實缺口。</p>
<div class="cards"><div class="card"><strong>156</strong><span>零成交證據確認，已重算</span></div><div class="card"><strong>135</strong><span>已終止交易，保留歷史</span></div><div class="card"><strong>16</strong><span>新掛牌，未滿 20 日</span></div><div class="card"><strong>18</strong><span>窗口包含停止交易</span></div></div>
<p>主20可計算數：<b>2,162 → 2,318 檔</b>。目前有效普通股 2,352 檔，主10已更新 2,335 檔，主20已更新 2,318 檔。</p>
<div class="notes">__NOTES__</div><div class="toolbar"><input id="search" placeholder="搜尋代號、名稱或原因" aria-label="搜尋股票"><select id="category" aria-label="篩選原因"><option value="">全部 325 檔</option value="recalculated">已重算 156</option><option value="terminated">已終止交易 135</option><option value="new_listing">新掛牌 16</option><option value="suspended">停止交易 18</option></select><span id="count">325 檔</span></div>
<div class="table"><table><thead><tr><th>股票</th><th>結論</th><th>原因、處理與證據</th><th>主10</th><th>主20</th></tr></thead><tbody>__ROWS__</tbody></table></div>
<footer>產生時間 __TIME__ · <a href="main-gap-resolution-20261104.json">完整 JSON 報告</a> · <a href="main-indicators.json">全市場計算結果</a></footer>
</main><script>const rows=[...document.querySelectorAll('tbody tr')],search=document.querySelector('#search'),category=document.querySelector('#category');function filter(){let n=0;for(const row of rows){const show=(!category.value||row.dataset.category===category.value)&&row.textContent.toLowerCase().includes(search.value.trim().toLowerCase());row.hidden=!show;if(show)n++;}document.querySelector('#count').textContent=n+' 檔';}search.addEventListener('input',filter);category.addEventListener('change',filter);</script></html>'''
html = html.replace("__ROWS__", "\n".join(rows)).replace("__TIME__", report["generated_at"]).replace("__NOTES__", "".join(f"<p>{escape(note)}</p>" for note in report["notes"]))
(REPORTS / "main-gap-resolution-20261104.html").write_text(html, encoding="utf-8")
print(json.dumps(dict(categories=counts, zero_trade_days=515, main20=current["summary"]["main20_current"]), ensure_ascii=False))
