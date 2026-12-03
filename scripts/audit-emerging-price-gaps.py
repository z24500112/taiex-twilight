"""Cross-check remaining emerging-market gaps without writing or inventing prices."""
import json,time,urllib.request,urllib.parse
from collections import defaultdict
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]/'reports'
audit=json.loads((ROOT/'20261107-history-audit-interim.json').read_text(encoding='utf-8-sig'))
dates=defaultdict(set)
for row in audit['gap_ranges']:
    if row['dataset']=='prices' and row['market']=='emerging' and row['reason'] not in ('confirmed_suspension','termination_boundary'):
        for day in row['dates']:dates[day].add(row['symbol'])
out=ROOT/'20261107-emerging-price-gap-probes.json'
saved=json.loads(out.read_text(encoding='utf-8')) if out.exists() else {}
print('Emerging missing-price dates:',len(dates),flush=True)
for index,(day,symbols) in enumerate(sorted(dates.items()),1):
    if day in saved and 'error' not in saved[day]:continue
    url='https://www.tpex.org.tw/www/zh-tw/emerging/des010?'+urllib.parse.urlencode({'date':day.replace('-','/'),'response':'json'})
    try:
        with urllib.request.urlopen(url,timeout=35) as r:d=json.load(r)
        if d.get('stat')!='ok' or d.get('date')!=day.replace('-',''):raise ValueError('source date or status mismatch')
        table=d['tables'][0]
        if table['fields'][0]!='證券代號' or table['fields'][10:14]!=['最後','成交量','成交金額','筆數']:raise ValueError('source schema mismatch')
        rows=[r for r in table['data'] if r[0] in symbols]
        saved[day]={'url':url,'symbols':sorted(symbols),'fields':table['fields'],'rows':rows,'total_source_rows':len(table['data'])}
        if rows:print('Source contains missing target',day,rows,flush=True)
    except Exception as exc:saved[day]={'url':url,'symbols':sorted(symbols),'error':str(exc)}
    out.write_text(json.dumps(saved,ensure_ascii=False,indent=2),encoding='utf-8')
    if index%20==0 or index==len(dates):print(index,'/',len(dates),flush=True)
    time.sleep(3)
