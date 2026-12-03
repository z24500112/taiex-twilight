"""Import only explicit exchange trading suspensions and resumption dates."""
import datetime
import html
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
records = json.loads((root / '20261107-emerging-corporate-details.json').read_text(encoding='utf-8'))
day = r'(?:民國)?(\d{3,4})年(\d{1,2})月(\d{1,2})日'
def date(groups):
    y, m, d = map(int, groups)
    return datetime.date(y + 1911 if y < 1911 else y, m, d).isoformat()

events, skipped = [], []
for key, record in records.items():
    data = record.get('body', {}).get('data', {})
    text = re.sub(r'\s+', '', html.unescape(re.sub('<[^>]+>', '', data.get('content', ''))))
    symbols = re.findall(r'股票代號[：:]\s*(\d{4})(?!\d)', data.get('subject', ''))
    stop = re.search(r'停止股票(?:櫃檯|興櫃)買賣期間[：:]' + day + r'至' + day, text)
    resume = re.search(r'新股票開始(?:櫃檯|興櫃)買賣日期[：:]' + day, text)
    if len(symbols) != 1 or not stop or not resume:
        skipped.append({'key': key, 'reason': 'No unambiguous explicit trading interval', 'subject': data.get('subject'), 'text': text})
        continue
    start, last, back = date(stop.groups()[:3]), date(stop.groups()[3:]), date(resume.groups())
    if not start <= last < back:
        raise ValueError(key)
    events.append({'symbol': symbols[0], 'start_date': start, 'end_date': last, 'resume_date': back,
                   'key': key, 'url': 'https://www.tpex.org.tw' + data['downHtml'],
                   'reason': data['subject'], 'evidence': record})
(root / '20261107-emerging-corporate-plan.json').write_text(json.dumps({'events': events, 'skipped': skipped}, ensure_ascii=False, indent=2), encoding='utf-8')
literal = "'" + json.dumps(events, ensure_ascii=False).replace("'", "''") + "'"
sql = f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE reviewed AS SELECT * FROM jsonb_to_recordset({literal}::jsonb)
AS e(symbol text,start_date date,end_date date,resume_date date,key text,url text,reason text,evidence jsonb);
DO $guard$ BEGIN
 IF EXISTS(SELECT 1 FROM reviewed e JOIN prices p ON p.symbol=e.symbol AND p.date>=e.start_date
 AND p.date<e.resume_date WHERE p.close>0 AND p.volume>0) THEN
 RAISE EXCEPTION 'Official suspension conflicts with positive saved trading'; END IF;
 IF EXISTS(SELECT 1 FROM reviewed e LEFT JOIN instruments i USING(symbol) WHERE i.symbol IS NULL) THEN
 RAISE EXCEPTION 'Unknown instrument'; END IF;
END $guard$;
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'suspension',start_date,resume_date,'2026-11-07','official-emerging-corporate-audit',key,url,reason,
evidence || jsonb_build_object('audit','20261107','explicit_last_suspended_day',end_date)
FROM reviewed ON CONFLICT(source,source_key) DO NOTHING;
INSERT INTO quality_refresh(symbol,from_date) SELECT symbol,min(start_date) FROM reviewed GROUP BY symbol
ON CONFLICT(symbol) DO UPDATE SET from_date=LEAST(quality_refresh.from_date,excluded.from_date);
SELECT jsonb_pretty(jsonb_build_object('events',(SELECT jsonb_agg(to_jsonb(e)-'evidence') FROM reviewed e),
'explained_missing_price_days',(SELECT count(DISTINCT(e.symbol,c.date)) FROM reviewed e JOIN calendar c
ON c.is_open AND c.date>=e.start_date AND c.date<e.resume_date WHERE NOT EXISTS
(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date=c.date))));
COMMIT;
"""
(root / '20261107-emerging-corporate-import.sql').write_text(sql, encoding='utf-8')
print(json.dumps({'events': [{k: e[k] for k in ('symbol','start_date','resume_date')} for e in events], 'skipped': len(skipped)}))
