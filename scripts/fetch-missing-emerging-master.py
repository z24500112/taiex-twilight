"""Recover missing historical instruments from exchange lifecycle evidence."""
import datetime as dt
import json
import re
import time
import urllib.parse
from pathlib import Path
import requests

root = Path(__file__).resolve().parents[1] / 'reports'
master = {r['symbol'] for r in json.loads((root/'20261107-instrument-master-final.json').read_text(encoding='utf-8-sig'))}
session = requests.Session()
out = root/'20261107-missing-emerging-master-evidence.json'
saved = json.loads(out.read_text(encoding='utf-8')) if out.exists() else {}
for label in ['terminations', 'stops']:
    data = json.loads((root/f'20261107-tpex-{label}.json').read_text(encoding='utf-8'))['body']
    for table in data['tables']:
        for row in table.get('data', []):
            title = row[3]
            codes = set(re.findall(r'(?:代號|代碼)[：:]?\s*(\d{4})(?!\d)', title)) - master
            if not codes:
                continue
            if label == 'terminations' and '興櫃' not in title:
                continue
            terminated = {s for x in saved.values() if x.get('label')=='terminations' for s in x.get('symbols',[])}
            if label == 'stops' and (not codes & terminated or ('停止在證券商營業處所買賣' not in title and '興櫃' not in title)):
                continue
            if label == 'terminations':
                match = re.search(r'自(\d{3})年(\d+)月(\d+)日起', title)
                if not match:
                    continue
                y,m,d = map(int, match.groups())
                if dt.date(y+1911,m,d) < dt.date(2021,11,7):
                    continue
            if row[2] in saved and 'body' in saved[row[2]]:
                continue
            url='https://www.tpex.org.tw/www/zh-tw/bulletin/annDetail?'+urllib.parse.urlsplit(row[4]).query
            try:
                response=session.get(url,timeout=35); response.raise_for_status(); body=response.json()
                if body.get('stat') != 'ok' or not body.get('data',{}).get('subject'):
                    raise ValueError('Missing official subject')
                saved[row[2]]={'symbols':sorted(codes),'label':label,'row':row,'url':url,'body':body}
                print(label,','.join(codes),'saved',flush=True)
            except Exception as exc:
                saved[row[2]]={'row':row,'url':url,'error':str(exc)}
                print(str(exc),flush=True)
            out.write_text(json.dumps(saved,ensure_ascii=False,indent=2),encoding='utf-8')
            time.sleep(2)
for year in range(2002,2021):
    path=root/f'20261107-emerging-listings-{year}.json'
    if path.exists():continue
    url=f'https://www.tpex.org.tw/www/zh-tw/company/latestEmerge?date={year}&response=json'
    response=session.get(url,timeout=35); response.raise_for_status(); body=response.json()
    path.write_text(json.dumps({'url':url,'body':body},ensure_ascii=False,indent=2),encoding='utf-8')
    print('listing year',year,flush=True); time.sleep(2)
