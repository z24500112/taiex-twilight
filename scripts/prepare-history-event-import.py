"""Create a reviewable, idempotent SQL import from official dated events.

Only explicit suspension dates are parsed. Ordinary missing prices never create
events. Positive trading during a proposed suspension rejects that proposal.
"""
import json
import re
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'reports'
STAMP = '20261107'
DAY = r'(\d{3,4})[年/](\d{1,2})[月/](\d{1,2})'

def dated(text):
    m = re.search(DAY, text)
    if not m:
        return None
    y, mo, d = map(int, m.groups())
    return date(y + 1911 if y < 1911 else y, mo, d).isoformat()

def read(name):
    return json.loads((ROOT / name).read_text(encoding='utf-8-sig'))

def literal(value):
    return "'" + value.replace("'", "''") + "'"

events = []
skipped = []
details = read(f'{STAMP}-twse-event-details.json')
resumptions = {}
for key, item in details.items():
    if 'body' not in item:
        continue
    row = item['body']['data'][0]
    if not re.search(r'恢復.*交易市場買賣', row[3]):
        continue
    match = re.search(r'(?:^|\n)[一二三四五六七八九十]+、恢復買賣[^：:\n]*日期[：:]\s*(?:民國)?' + DAY, row[5])
    if match:
        for symbol in re.findall(r'代號[：:]\s*(\d{4})(?!\d)', row[3]):
            resumptions.setdefault(symbol, []).append({'date': dated(match[0]), 'url': item['url'], 'announcement': row[5]})
for row in read(f'{STAMP}-tpex-reductions.json')['tables'][0]['data']:
    start = re.search(r'停止買賣日期:</th><td>([^<]+)', row[10])
    resume = re.search(r'恢復買賣日期:</th><td>([^<]+)', row[10])
    if not start or not resume:
        skipped.append({'source': 'tpex', 'row': row, 'reason': '日期格式不符'})
        continue
    events.append({'symbol': row[1], 'start_date': dated(start[1]), 'resume_date': dated(resume[1]),
                   'source': 'tpex-reduction', 'source_key': row[1] + ':' + dated(start[1]),
                   'url': 'https://www.tpex.org.tw/zh-tw/announce/market/reduction/reference.html',
                   'reason': '減資換發股票停止買賣', 'evidence': {'row': row, 'audit': STAMP}})

for key, item in details.items():
    if 'body' not in item:
        skipped.append({'key': key, 'reason': '公告下載失敗'})
        continue
    row = item['body']['data'][0]
    title, body = row[3], row[5]
    symbols = set(re.findall(r'代號[：:]\s*(\d{4})(?!\d)', title))
    if not symbols:
        continue
    start = re.search(r'舊股票停止在市場買賣日期[：:]\s*自?' + DAY, body)
    resume = re.search(r'新股票上市開始買賣暨舊股票終止上市日期[：:]\s*' + DAY, body)
    reason = '減資換發股票停止買賣'
    if not start or not resume:
        # This exact heading applies to securities trading, not a shareholder
        # register closure, margin eligibility or a future delisting decision.
        if not re.search(r'有價證券.*停止在.*交易市場買賣', title):
            continue
        start = re.search(r'(?:^|\n)[一二三四五六七八九十]+、(?:併案)?停止買賣日期[：:]\s*(?:民國)?' + DAY, body)
        resume = None
        reason = '證交所停止買賣及恢復買賣公告'
    if not start:
        skipped.append({'key': key, 'title': title, 'reason': '沒有可確定的停止買賣日期'})
        continue
    for symbol in sorted(symbols):
        proof = None
        resume_date = dated(resume[0]) if resume else None
        if resume_date is None:
            matches = sorted([r for r in resumptions.get(symbol, []) if r['date'] > dated(start[0])], key=lambda r: r['date'])
            if not matches:
                skipped.append({'key': key, 'symbol': symbol, 'reason': '尚缺官方復牌日期；不由無行情推定完整停牌期間'})
                continue
            proof = matches[0]
            resume_date = proof['date']
        events.append({'symbol': symbol, 'start_date': dated(start[0]),
                       'resume_date': resume_date,
                       'source': 'twse-history-audit', 'source_key': key + ':' + symbol,
                       'url': 'https://www.twse.com.tw/zh/announcement/announcement/detail.html?' + key,
                       'reason': reason, 'evidence': {'announcement': body, 'title': title, 'audit': STAMP, 'resumption': proof}})

events = [e for e in events if e['start_date'] and e['start_date'] <= '2026-11-06']
(ROOT / f'{STAMP}-historical-events-plan.json').write_text(json.dumps({'events': events, 'unparsed': skipped}, ensure_ascii=False, indent=2), encoding='utf-8')
payload = literal(json.dumps(events, ensure_ascii=False))
sql = f'''\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE history_event_candidates AS
SELECT e.*,e.resume_date AS verified_resume
FROM jsonb_to_recordset({payload}::jsonb) AS e(symbol text,start_date date,resume_date date,source text,source_key text,url text,reason text,evidence jsonb)
WHERE EXISTS(SELECT 1 FROM instruments i WHERE i.symbol=e.symbol);
CREATE TEMP TABLE history_event_accepted AS SELECT * FROM history_event_candidates e
WHERE verified_resume>start_date
AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date>=e.start_date AND p.date<coalesce(e.verified_resume,'2999-12-31') AND p.volume>0 AND p.close>0);
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'suspension',start_date,verified_resume,'2026-11-07',source,source_key,url,reason,
evidence || jsonb_build_object('resume_evidence','官方恢復買賣日期')
FROM history_event_accepted
ON CONFLICT(source,source_key) DO UPDATE SET start_date=excluded.start_date,resume_date=excluded.resume_date,
evidence=excluded.evidence,reason=excluded.reason,revision=nextval('data_revision_seq'),fetched_at=now()
WHERE (instrument_events.start_date,instrument_events.resume_date,instrument_events.evidence)
IS DISTINCT FROM(excluded.start_date,excluded.resume_date,excluded.evidence);
SELECT jsonb_pretty(jsonb_build_object('candidates',(SELECT count(*) FROM history_event_candidates),'accepted',(SELECT count(*) FROM history_event_accepted),
'rejected',(SELECT jsonb_agg(to_jsonb(e)-'evidence') FROM history_event_candidates e WHERE NOT EXISTS(SELECT 1 FROM history_event_accepted a WHERE a.source=e.source AND a.source_key=e.source_key))));
COMMIT;
'''
(ROOT / f'{STAMP}-historical-events-import.sql').write_text(sql, encoding='utf-8')
print(f'{len(events)} candidates; {len(skipped)} unparsed; SQL prepared, not applied')
