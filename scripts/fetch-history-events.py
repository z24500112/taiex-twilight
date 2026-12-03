"""Cache public exchange announcement evidence for the current coverage audit.

This script does not write database rows or infer suspensions from missing prices.
Downloaded bodies are inspected before producing a reviewed import manifest.
"""
import json
import re
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'reports'
STAMP = '20261107'

def read(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8-sig'))

audit = read(f'{STAMP}-history-audit-before.json')
symbols = {r['symbol'] for r in audit['gap_ranges'] if r['dataset'] == 'prices'}
symbols.add('1592')
items = {}
for name in ['twse-stop-announcements', 'twse-reduction-announcements', 'twse-resumption-announcements']:
    for row in read(f'{STAMP}-{name}.json')['data']:
        codes = set(re.findall(r'代號[：:]\s*(\d{4})(?!\d)', row[3]))
        if codes & symbols and not re.search('融資|融券|認購|認售|債券|轉換公司債', row[3]):
            items[row[4]] = row
out = ROOT / f'{STAMP}-twse-event-details.json'
saved = json.loads(out.read_text(encoding='utf-8')) if out.exists() else {}
print('Candidate announcements:', len(items), flush=True)
for index, (key, row) in enumerate(items.items(), 1):
    if key in saved and 'body' in saved[key]:
        continue
    time.sleep(3)
    url = f'https://www.twse.com.tw/rwd/zh/announcement/announcement_detail?id={key}&response=json'
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'TWStock-HistoryAudit/1.0'})
        with urllib.request.urlopen(req, timeout=35) as response:
            body = json.load(response)
        if body.get('stat') != 'ok' or not body.get('data'):
            raise ValueError('No official announcement body')
        saved[key] = {'row': row, 'url': url, 'body': body}
    except Exception as exc:
        saved[key] = {'row': row, 'url': url, 'error': str(exc)}
    out.write_text(json.dumps(saved, ensure_ascii=False, indent=2), encoding='utf-8')
    if index % 20 == 0 or index == len(items):
        print(f'{index}/{len(items)} checked', flush=True)
