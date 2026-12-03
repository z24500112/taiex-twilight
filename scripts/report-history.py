"""Produce a Chinese, read-only coverage report from saved audit evidence."""
import csv
import html
import json
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORTS = ROOT / 'reports'
STAMP = '20261107'

def read(name):
    return json.loads((REPORTS / name).read_text(encoding='utf-8-sig'))

DATASETS = {'prices': '每日行情', 'institutions': '外資／投信買賣股數', 'dealer': '自營商買賣股數（已有法人列但欄位缺漏）', 'broker': '主力淨買賣超', 'shares': '當時有效發行股數'}
MARKETS = {'twse': '上市', 'tpex': '上櫃', 'emerging': '興櫃', 'unknown': '市場待確認'}
REASONS = {
    'needs_source_check': '來源缺漏／仍待查核，不以零補值',
    'confirmed_suspension': '已有停止交易期間證據，不虛構行情',
    'termination_boundary': '終止交易生效日，不視為仍應交易',
    'emerging_source_gap': '興櫃資料來源缺漏，必要數值尚未取得',
    'before_current_market_listing': '目前市場掛牌日前的歷史缺漏；前市場尚待完整對照',
    'official_also_unlisted': '已核對上市櫃官方法人表，亦未列出；保留未知',
    'official_price_unavailable': '已核對上市櫃官方行情，仍無可用行情列',
    'official_emerging_unavailable': '已核對興櫃官方日表，價量仍缺值或未列出，不當作零成交',
    'provider_no_data': '來源查詢該區間未回傳主力資料；不以零代替',
    'dealer_category_unavailable': '法人紀錄有其他類別，但未提供自營商買進／賣出股數',
}

def main():
    after = read(f'{STAMP}-history-audit-after.json')
    repair = read(f'{STAMP}-history-repair-summary.json')
    inventory = read(f'{STAMP}-dataset-inventory-after.json')
    periodic = read(f'{STAMP}-period-coverage-audit.json')
    supplemental = read(f'{STAMP}-supplementary-coverage-audit.json')
    financial_repair = read(f'{STAMP}-financial-gap-result.json')
    calendar = read(f'{STAMP}-independent-calendar-audit.json')
    validity = read(f'{STAMP}-price-validity-audit.json')
    master_check = read(f'{STAMP}-historical-master-check.json')
    holding_repair = read(f'{STAMP}-holding-gap-result.json')
    period_probes = read(f'{STAMP}-period-gap-probe-result.json')
    metrics_check = read(f'{STAMP}-metrics-after-recalc.json')
    latest_quality = read(f'{STAMP}-latest-quality-result.json')
    gaps = after['gap_ranges'] or []
    rows = []
    totals = defaultdict(lambda: {'symbols': set(), 'days': 0})
    for label in DATASETS.values():
        totals[label]  # Keep zero-gap categories visible, especially historical shares.
    explained = defaultdict(lambda: {'symbols': set(), 'days': 0})
    for r in gaps:
        label = DATASETS[r['dataset']]
        target = explained if r['reason'] in ('confirmed_suspension', 'termination_boundary') else totals
        target[label]['symbols'].add(r['symbol'])
        target[label]['days'] += r['missing_days']
        rows.append([r['symbol'], r['name'], MARKETS.get(r['market'], '市場待確認'),
                     'ETF' if r['kind'] == 'etf' else '股票', label,
                     REASONS.get(r['reason'], '待確認'), r['start'], r['end'], r['missing_days'],
                     '、'.join(r['dates'])])
    csv_name = f'{STAMP}-五年資料缺漏明細.csv'
    with (REPORTS / csv_name).open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['股票代號', '名稱', '保存的市場分類', '類型', '資料種類', '原因／證據狀態', '缺漏起日', '缺漏迄日', '股票日數', '完整缺漏日期'])
        writer.writerows(rows)
    leading = after['leading_history_unknown'] or []
    leading_name = f'{STAMP}-掛牌與早期歷史待確認.csv'
    with (REPORTS / leading_name).open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['股票代號', '名稱', '市場', '類型', '最早已保存行情', '保存的掛牌日', '終止日', '說明'])
        for r in leading:
            writer.writerow([r['symbol'], r['name'], MARKETS.get(r['market'], '市場待確認'), 'ETF' if r['kind']=='etf' else '股票',
                             r['first_price'], r['listed_on'], r['delisted_on'], '最早行情以前仍缺完整掛牌／轉板證據，未宣稱完整'])
    e = lambda x: html.escape(str(x))
    validity_csv = f'{STAMP}-無有效收盤價紀錄.csv'
    with (REPORTS / validity_csv).open('w',encoding='utf-8-sig',newline='') as f:
        writer=csv.writer(f)
        writer.writerow(['股票代號','名稱','日期','市場','成交股數','成交金額','原始收盤值','狀態'])
        for r in validity['rows'] or []:
            writer.writerow([r['symbol'],r['name'],r['date'],MARKETS.get(r['market'],'市場待確認'),r['volume'],r['amount'],r['close'],
                             '有成交量但無有效一般交易收盤價，不能當成零成交' if (r['volume'] or 0)>0 else '來源無有效收盤價；不產生有效 K 棒'])
    invalid_active=sum(r['active_without_close'] for r in validity['summary'] or [])
    invalid_zero=sum(r['zero_volume_without_close'] for r in validity['summary'] or [])
    summary = ''.join(f'<tr><td>{e(k)}</td><td>{len(v["symbols"]):,}</td><td>{v["days"]:,}</td></tr>' for k, v in totals.items())
    explained_summary = '、'.join(f'{k} {v["days"]:,} 個股票日' for k,v in explained.items())
    repairs = ''.join(f'<tr><td>{e(r["label"])}</td><td>{e(r["rows"])}</td><td>{e(r.get("note", ""))}</td></tr>' for r in repair['repairs'])
    sources = ''.join(f'<li><a href="{e(r["url"])}">{e(r["label"])}</a></li>' for r in repair.get('sources', []))
    import re
    catalog = {}
    for line in (ROOT/'internal/provider/catalog.go').read_text(encoding='utf-8').splitlines():
        fields = dict(re.findall(r'(ID|Name|Group|Frequency): "([^"]*)"', line))
        if 'ID' in fields:
            catalog[fields['ID']] = fields | {'on_demand': 'OnDemand: true' in line}
    saved_datasets = {r['dataset'] for r in inventory}
    inventory += [{'dataset': ds, 'rows': 0, 'symbols': 0, 'dates': 0, 'earliest': '—', 'latest': '—'}
                  for ds in catalog if ds not in saved_datasets]
    inventory.sort(key=lambda r: r['dataset'])
    period_csv = f'{STAMP}-週月行情財報營收與持股候選缺期.csv'
    with (REPORTS / period_csv).open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['股票代號', '名稱', '保存的市場分類', '資料種類', '狀態／限制', '候選缺期期數', '缺少期別'])
        for r in periodic['gaps'] or []:
            writer.writerow([r['symbol'], r['name'], MARKETS.get(r['market'], '市場待確認'), catalog.get(r['dataset'], {}).get('Name', '資料定義待確認'),
                             r['reason'], r['periods'], '、'.join(r['missing_periods'])])
    period_summary = ''.join(f'<tr><td>{e(catalog.get(r["dataset"], {}).get("Name", "資料定義待確認"))}</td><td>{r["symbols"]:,}</td><td>{r["candidate_periods"]:,}</td><td>{e(r["reason"])}</td></tr>' for r in periodic['summary'] or [])
    supplemental_csv = f'{STAMP}-估值與其他籌碼候選缺日.csv'
    with (REPORTS / supplemental_csv).open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['股票代號','名稱','保存的市場分類','資料種類','適用性／缺漏狀態','股票日數','完整日期'])
        for r in supplemental['gaps'] or []:
            writer.writerow([r['symbol'],r['name'],MARKETS.get(r['market'],'市場待確認'),catalog.get(r['dataset'],{}).get('Name','資料定義待確認'),r['reason'],r['stock_days'],'、'.join(r['missing_dates'])])
    supplemental_summary = ''.join(f'<tr><td>{e(catalog.get(r["dataset"], {}).get("Name", "資料定義待確認"))}</td><td>{r["symbols"]:,}</td><td>{r["stock_days"]:,}</td><td>{e(r["reason"])}</td></tr>' for r in supplemental['summary'] or [])
    recovered_periods = sum(r['periods'] for r in financial_repair.get('recovered') or [])
    week_month_probes = [r for r in period_probes['datasets'] if r['dataset'] != 'TaiwanStockHoldingSharesPer']
    inventory_rows = ''
    for r in inventory:
        c = catalog.get(r['dataset'], {})
        note = '按需下載' if c.get('on_demand') else {
            'master': '目前主檔；不等同完整歷史名冊', 'event': '僅發生事件時有資料',
            'weekly': '按週', 'monthly': '按月，未完成月份可能尚未公布',
            'quarterly': '按季；期別不等於公告時間',
        }.get(c.get('Frequency'), '依標的適用性與來源發布日期')
        if not r['rows']:
            note += '；目前尚無保存紀錄'
        if r['dataset']=='TaiwanStockMarketValueWeight': note += '；來源部分日期未回傳，不能補零'
        if r['dataset']=='TaiwanStockGovernmentBankBuySell': note += '；2023/01/11 重查仍無資料'
        inventory_rows += f'<tr><td>{e(c.get("Name", "資料定義待確認"))}</td><td>{r["rows"]:,}</td><td>{r["symbols"]:,}</td><td>{r["dates"]:,}</td><td>{e(r["earliest"])} ～ {e(r["latest"])}</td><td>{e(note)}</td></tr>'
    core = after['core_coverage']
    expected = sum(r['expected_stock_days'] for r in core)
    present = sum(r['price_days'] for r in core)
    valid = sum(r['positive_close_days'] for r in core)
    institutions = sum(r['institutional_days'] for r in core)
    stocks = sum(r['symbols'] for r in after['universe'])
    pending = [j for j in repair.get('jobs', []) if j['state'] != 'completed']
    pending_analysis = repair.get('analysis_pending', 0) + repair.get('quality_pending', 0)
    recalculated = sum(j['done'] for j in repair.get('jobs', []) if j['kind'] == 'recalculate' and j['state'] == 'completed')
    metric_mismatches = sum(r['mismatches'] for r in metrics_check['summary'])
    quality_names = {'resolved': '窗口完整且已重算', 'new_listing': '新掛牌窗口不足', 'suspended': '有停牌證據', 'terminated': '已終止交易', 'unresolved': '待查核', 'pending_recalculation': '待重算'}
    quality_summary = '、'.join(f'{quality_names.get(r["category"], "其他")} {r["symbols"]:,} 檔' for r in latest_quality['summary'])
    status = '尚有修補、重算或查核工作未完成' if pending or pending_analysis else '修補與重算工作已完成；資料仍有下列缺口'
    payload = json.dumps([r[:9] for r in rows], ensure_ascii=False).replace('<', '\\u003c')
    page = f'''<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>暮盤｜五年資料查核與修補報告</title><style>
*{{box-sizing:border-box}}body{{margin:0;background:#0b121c;color:#dce5f1;font:16px/1.65 system-ui,sans-serif}}main{{max-width:1200px;margin:auto;padding:24px}}h1{{font-size:28px;color:#e5c789}}h2{{font-size:21px;margin-top:32px}}a{{color:#aaceff}}.muted{{color:#a3b5cd}}.notice{{border-left:4px solid #e5c789;background:#182331;padding:16px}}.cards{{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:22px 0}}.card{{padding:16px;background:#162130;border:1px solid #34455d;border-radius:10px}}.card strong{{display:block;font-size:25px}}.scroll{{overflow:auto}}table{{border-collapse:collapse;width:100%;font-size:14px}}td,th{{padding:10px;text-align:left;border-bottom:1px solid #34455d;vertical-align:top}}th{{white-space:nowrap;color:#e5c789}}input,select,button{{padding:10px;color:inherit;background:#162130;border:1px solid #4c607c;border-radius:6px;font:inherit}}.controls{{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}}input{{flex:1;min-width:160px}}button:disabled{{opacity:.5}}.reason{{min-width:200px}}@media(max-width:600px){{main{{padding:14px}}h1{{font-size:23px}}.controls select{{width:100%}}}}
</style><main><h1>暮盤｜五年資料查核與修補</h1>
<p>{e(after['start'])} ～ {e(after['end'])} · {after['trading_dates']:,} 個市場交易日 · {stocks:,} 檔期間內標的</p>
<p class="muted">查核時間：{e(after['generated_at'])}</p><div class="notice">{e(status)}。工作完成代表已完成可執行的查詢與保存，不代表所有股票、欄位和歷史日期均有資料。</div>
<div class="cards"><div class="card">已保存行情股票日<strong>{present:,}</strong></div><div class="card">有正值收盤價股票日<strong>{valid:,}</strong></div><div class="card">外資／投信欄位齊全股票日<strong>{institutions:,}</strong></div><div class="card">日曆／生命週期候選股票日<strong>{expected:,}</strong></div></div>
<p>「股票日」是一檔股票的一個交易日。候選日數包含停牌與終止交易邊界，不能直接當成可取得資料筆數；沒有交易的日期不補虛構 K 棒。</p>
<p>獨立交易日核對：已查證交所 {calendar['months_checked']} 個月的指數日資料，{calendar['official_open_dates']:,} 個交易日；日曆少列 {len(calendar['missing_in_saved_calendar'])} 日、多列 {len(calendar['saved_without_index_evidence'])} 日，查詢失敗 {len(calendar['errors'])} 個月。</p>
<p>歷史名冊核對：已補建 {master_check['recovered_emerging_symbols']} 檔漏列的已終止興櫃股票；上櫃終止／轉板名冊核對 {master_check['tpex_terminated_or_transferred_checked']} 筆，未建檔 {len(master_check['tpex_missing'])} 筆。平台目前未支援六位碼臺灣存託憑證，例如 912398 友佳-DR，未計入此份完整率；不能將本報告擴大解讀為所有證券種類皆完整。</p>
<h2>本次修補後的保存狀態</h2><p>以下是相關紀錄目前的保存數量，部分期別包含原有資料，不一概視為本次新增筆數。資料列、財報科目與事件證據單位不同，項目也可能重疊，不可直接加總為補回股票日數；持股分級等實際缺期修補成果另列於下方。</p><div class="scroll"><table><thead><tr><th>項目</th><th>修補後保存數量</th><th>說明</th></tr></thead><tbody>{repairs}</tbody></table></div>
<p>已完成 {recalculated:,} 個逐股重算項目（不同工作可能含同股）。另外以獨立 SQL 核對 {metrics_check['symbols']:,} 檔、{metrics_check['cases']:,} 個股票日期的投信五日股本比例、主10與主20，包含最新日與本次修訂後各年度代表日期；數值或缺值狀態不一致共 {metric_mismatches:,} 項。核對時間：{e(metrics_check['generated_at'])}。</p>
<p>最新正式資料日 {e(latest_quality['date'])} 的主10／主20追蹤案件：{e(quality_summary)}。此分類只表示最新20日計算窗口，不代表整段五年籌碼均完整；明細可在網站資料中心查看。</p>
<h2>剩餘缺口</h2><div class="scroll"><table><thead><tr><th>資料種類</th><th>涉及股票數</th><th>缺少股票日</th></tr></thead><tbody>{summary}</tbody></table></div>
<p>以上已排除具停牌或終止交易邊界證據的日期（{e(explained_summary)}）；這些日期不應補虛構交易。完整清單仍保留已釐清的原因以供追溯。</p>
<p>各類股票數可能重疊。主力、法人及股數按有行情的日期查核；股數使用當時有效歷史紀錄，ETF 不計公司股本缺口。新增歷史行情可能揭露此前未列入的籌碼缺口，不能只用前後缺漏總數判斷修補成效。</p>
<p>另有 {invalid_active:,} 個股票日有成交量但沒有有效收盤價，{invalid_zero:,} 個股票日成交量為零且無有效收盤價，均不當作可用 K 棒。抽查正峰、東訊、力銘及洛碁的 2026/11 月原始資料，官方同樣未提供一般交易收盤價；未把零股或其他成交的量額硬推為一般交易收盤價。<a href="{e(validity_csv)}" download>下載無有效收盤價明細</a>。</p>
<p><a href="{e(csv_name)}" download>下載完整缺漏 CSV（包含每個缺少日期）</a></p>
<p>另有 {len(leading):,} 檔的初始掛牌或早期市場歷史仍待確認：<a href="{e(leading_name)}" download>下載待確認名單</a>。此名單可能與逐日缺漏清單重疊，缺漏日數目前不能可靠估算。</p>
<div class="controls"><input id="search" aria-label="股票代號或名稱" placeholder="搜尋股票代號或名稱"><select id="dataset" aria-label="資料種類"><option value="">所有資料種類</option>{''.join(f'<option>{e(x)}</option>' for x in DATASETS.values())}</select><select id="market" aria-label="市場"><option value="">所有市場</option>{''.join(f'<option>{e(x)}</option>' for x in MARKETS.values())}</select></div>
<div class="scroll"><table><thead><tr><th>代號</th><th>名稱</th><th>市場</th><th>類型</th><th>資料</th><th>原因</th><th>起日</th><th>迄日</th><th>日數</th></tr></thead><tbody id="items"></tbody></table></div>
<div class="controls"><button id="prev">上一頁</button><span id="page"></span><button id="next">下一頁</button></div>
<h2>其他已匯入資料集</h2><p>下表為實際保存範圍與筆數，包括暖機及目前主檔。出現日期或筆數不表示每檔股票、每個科目都完整；不適用、尚未公布及來源缺漏分開判讀。官方補缺另存於正式行情／籌碼表，已計入上方核心查核。</p>
<div class="scroll"><table><thead><tr><th>資料</th><th>明細筆數</th><th>代號數</th><th>資料日期數</th><th>已保存日期</th><th>頻率／限制</th></tr></thead><tbody>{inventory_rows}</tbody></table></div>
<h2>週月行情、財報、營收與持股分級候選缺期</h2><p>另以每期曾有行情的標的核對已保存期別。這是待核對名單，不能把「曾交易」當成每季必須公布報表的證據；興櫃報表頻率、特殊公司適用性及最新一期發布進度仍需區分。已存在報表也不代表所有科目與公告時間完整。</p>
<p>本次另逐股重查 {financial_repair['target_periods']:,} 個財報／營收候選缺期，實際補回 {recovered_periods:,} 期；重新取得已保存的其他期別不算補缺成果。</p>
<p>週、月行情另重查 {sum(r['target_periods'] for r in week_month_probes):,} 個股票期別，補回 {sum(r['recovered'] for r in week_month_probes):,} 期。持股分級逐股核對 {holding_repair['targets']:,} 個候選股票週，補回 {holding_repair['recovered_periods']:,} 期、涉及 {holding_repair['recovered_symbols']:,} 檔，仍未取得 {holding_repair['remaining_periods']:,} 期。未取得資料不一概視為下載失敗，仍須看適用性與來源發布狀態。</p>
<p>月營收依實際營收月份列期別，來源索引為次月首日；持股分級按週對齊並以週五代表該週，假日不視為額外缺期。<a href="{e(period_csv)}" download>下載逐股候選缺期 CSV</a></p>
<div class="scroll"><table><thead><tr><th>資料</th><th>涉及股票</th><th>候選期數</th><th>狀態／限制</th></tr></thead><tbody>{period_summary}</tbody></table></div>
<h2>還原價、估值與其他籌碼</h2><p>以下是已有行情、但對應資料集沒有該日紀錄的候選清單。融資融券、當沖與盤後交易另受資格及活動限制，ETF 不套用公司本益比；不能把這些數量直接當作下載失敗或補成零。<a href="{e(supplemental_csv)}" download>下載逐股日期與原因</a></p>
<div class="scroll"><table><thead><tr><th>資料</th><th>涉及股票</th><th>候選股票日</th><th>適用性／缺漏狀態</th></tr></thead><tbody>{supplemental_summary}</tbody></table></div>
<h2>判讀限制</h2><ul><li>缺少確切初始掛牌日期、或前市場歷史對照不完整的標的，仍標示待確認；不宣稱已完整還原當年的股票池。</li><li>市場欄依資料庫保存分類；轉板前的分類仍須以事件證據進一步核對。</li><li>官方表沒有列出的法人資料仍為未知，不當作零買賣。</li><li>財報期別不等於公告日期；尚未取得公告證據者，不能因本次補入就提前用於正式回測。</li><li>股利、停復牌等事件沒有發生就不應有每日資料；來源較晚開始的資料集不虛構五年前紀錄。</li><li>分鐘、逐筆、券商分點明細與新聞維持按需下載，不列入五年全市場逐日完整率。</li></ul>
<h2>官方查核來源</h2><ul>{sources}</ul><p class="muted">分析規則與 Excel 歷史結果未改寫；來源缺值保留缺值，補抓及重算均保存工作紀錄。</p></main>
<script>const all={payload};let current=0,filtered=all;const size=50;function render(){{let q=document.querySelector('#search').value.trim();let d=document.querySelector('#dataset').value;let m=document.querySelector('#market').value;filtered=all.filter(r=>(!q||(r[0]+' '+r[1]).includes(q))&&(!d||r[4]===d)&&(!m||r[2]===m));current=Math.min(current,Math.max(0,Math.ceil(filtered.length/size)-1));let body=document.querySelector('#items');body.replaceChildren();for(let r of filtered.slice(current*size,(current+1)*size)){{let tr=document.createElement('tr');for(let [i,v] of r.entries()){{let td=document.createElement('td');td.textContent=v;if(i===5)td.className='reason';tr.append(td)}}body.append(tr)}}document.querySelector('#page').textContent=`${{filtered.length}} 列 · ${{current+1}}／${{Math.max(1,Math.ceil(filtered.length/size))}} 頁`;document.querySelector('#prev').disabled=current===0;document.querySelector('#next').disabled=(current+1)*size>=filtered.length}}for(let id of ['search','dataset','market'])document.querySelector('#'+id).addEventListener('input',()=>{{current=0;render()}});document.querySelector('#prev').onclick=()=>{{current--;render()}};document.querySelector('#next').onclick=()=>{{current++;render()}};render();</script></html>'''
    (REPORTS / f'{STAMP}-五年資料查核報告.html').write_text(page, encoding='utf-8')
    print(f'{len(rows):,} gap groups; report and CSV written')

if __name__ == '__main__':
    main()
