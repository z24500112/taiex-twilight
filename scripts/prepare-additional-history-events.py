"""Import explicit official suspension dates, with verified resumption or termination.

No interval is inferred from missing prices. Open-ended announcements require
an independently recorded delisting; any positive trading contradicts the import.
"""
import json
import re
from datetime import date
from pathlib import Path
from urllib.parse import urljoin

ROOT = Path(__file__).resolve().parents[1] / 'reports'
DAY = r'(\d{3,4})[年/](\d{1,2})[月/](\d{1,2})日?'

def read(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8-sig'))

def dated(match):
    y, m, d = map(int, match.groups()[-3:])
    return date(y + 1911 if y < 1911 else y, m, d).isoformat()

def link(row):
    return urljoin('https://www.tpex.org.tw/zh-tw/announce/market/announce.html', row[4])

detail_file = ROOT / '20261107-tpex-event-details.json'
tpex_details = json.loads(detail_file.read_text(encoding='utf-8')) if detail_file.exists() else {}

def full_rows(label):
    for original in read(f'20261107-tpex-{label}.json')['body']['tables'][0]['data']:
        row = original.copy()
        detail = tpex_details.get(row[2], {}).get('body', {}).get('data', {})
        row[3] = detail.get('subject', row[3])
        yield row

resumptions = {}
for row in full_rows('resumptions'):
    title = re.split(r'[；;]', row[3].replace(' ', ''))[0]
    codes = re.findall(r'代號[：:]\s*(\d{4})(?!\d)', title)
    match = re.search(DAY + r'起[，,]?恢復(?:在證券商營業處所買賣|為櫃檯買賣|交易)', title)
    if len(codes) == 1 and match and not re.search('認購|認售|公司債', title):
        resumptions.setdefault(codes[0], []).append({'date': dated(match), 'url': link(row), 'row': row})

events = []
for row in full_rows('stops'):
    title = re.split(r'[；;]', row[3].replace(' ', ''))[0]
    codes = re.findall(r'代號[：:]\s*(\d{4})(?!\d)', title)
    match = re.search(DAY + r'起[，,]?停止在證券商營業處所買賣', title)
    if len(codes) != 1 or not match or re.search('認購|認售|公司債', title):
        continue
    start = dated(match)
    resumes = sorted([r for r in resumptions.get(codes[0], []) if r['date'] > start], key=lambda r: r['date'])
    proof = resumes[0] if resumes else None
    events.append({'symbol': codes[0], 'start_date': start, 'resume_date': proof['date'] if proof else None,
                   'source': 'tpex-history-audit', 'source_key': row[2] + ':' + codes[0], 'url': link(row),
                   'reason': '櫃買中心停止交易公告', 'evidence': {'announcement': row, 'full_announcement': tpex_details.get(row[2]), 'resumption': proof, 'audit': '20261107'}})

details = read('20261107-twse-event-details.json')
for key, item in details.items():
    if 'body' not in item:
        continue
    row = item['body']['data'][0]
    if not re.search(r'有價證券.*停止在.*交易市場買賣', row[3]):
        continue
    start = re.search(r'(?:^|\n)[一二三四五六七八九十]+、(?:併案)?停止買賣日期[：:]\s*(?:民國)?' + DAY, row[5])
    if not start:
        continue
    for code in re.findall(r'代號[：:]\s*(\d{4})(?!\d)', row[3]):
        events.append({'symbol': code, 'start_date': dated(start), 'resume_date': None,
                       'source': 'twse-termination-suspension-audit', 'source_key': key + ':' + code,
                       'url': 'https://www.twse.com.tw/zh/announcement/announcement/detail.html?' + key,
                       'reason': '證交所停止交易公告；另核對終止上市紀錄',
                       'evidence': {'announcement': row[5], 'title': row[3], 'audit': '20261107'}})

events = [e for e in events if e['start_date'] <= '2026-11-06']
(ROOT / '20261107-additional-events-plan.json').write_text(json.dumps(events, ensure_ascii=False, indent=2), encoding='utf-8')
payload = "'" + json.dumps(events, ensure_ascii=False).replace("'", "''") + "'"
sql = f'''\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT e.*,i.delisted_on,
 EXISTS(SELECT 1 FROM instrument_events current WHERE current.symbol=e.symbol AND current.source='tpex-stopped'
 AND current.observed_on>='2026-11-06' AND current.resume_date IS NULL) AS confirmed_still_suspended
 FROM jsonb_to_recordset({payload}::jsonb)
 AS e(symbol text,start_date date,resume_date date,source text,source_key text,url text,reason text,evidence jsonb)
 JOIN instruments i USING(symbol);
CREATE TEMP TABLE accepted AS SELECT * FROM candidates e
 WHERE (coalesce(resume_date,delisted_on)>start_date OR (resume_date IS NULL AND confirmed_still_suspended))
 AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date>=e.start_date
 AND p.date<coalesce(e.resume_date,e.delisted_on,'2026-11-07'::date) AND p.volume>0 AND p.close>0)
 AND NOT EXISTS(SELECT 1 FROM instrument_events old WHERE old.symbol=e.symbol AND old.kind='suspension'
 AND old.start_date=e.start_date AND old.resume_date IS NOT NULL AND e.resume_date IS NULL);
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
 SELECT symbol,'suspension',start_date,resume_date,'2026-11-07',source,source_key,url,reason,
 evidence || jsonb_build_object('verified_termination',delisted_on,'confirmed_still_suspended',confirmed_still_suspended,'no_resumption_inferred',true)
 FROM accepted ON CONFLICT(source,source_key) DO UPDATE SET start_date=excluded.start_date,resume_date=excluded.resume_date,
 evidence=excluded.evidence,revision=nextval('data_revision_seq'),fetched_at=now()
 WHERE (instrument_events.start_date,instrument_events.resume_date,instrument_events.evidence)
 IS DISTINCT FROM(excluded.start_date,excluded.resume_date,excluded.evidence);
SELECT jsonb_pretty(jsonb_build_object('accepted',(SELECT jsonb_agg(to_jsonb(a)-'evidence') FROM accepted a),
 'rejected',(SELECT jsonb_agg(to_jsonb(e)-'evidence') FROM candidates e WHERE NOT EXISTS(SELECT 1 FROM accepted a WHERE a.source=e.source AND a.source_key=e.source_key))));
COMMIT;
'''
(ROOT / '20261107-additional-events-import.sql').write_text(sql, encoding='utf-8')
print(f'{len(events)} explicit suspension candidates prepared')
