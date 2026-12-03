"""Reconcile saved official evidence; emit reviewable SQL without applying it.

2026-11-15 scope: ordinary stocks (including TWSE innovation board) and ETFs.
ISIN includes future listings and a stale ETF, so it is not a trading roster.
"""
import collections
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'reports/20261115-official-listings'
DAY = '2026-11-15'
rows = json.loads((OUT / 'selected.json').read_text(encoding='utf-8'))
local = json.loads((OUT / 'local-before.json').read_text(encoding='utf-8-sig'))
etfs = {s.split()[0] for s in json.loads((OUT / 'tpex-current-etf.json').read_text(encoding='utf-8'))['suggestions']}
active = []
excluded = []
for original in rows:
    r = dict(original, listed_on=original['listed_on'].replace('/', '-'))
    if r['market'] == 'tpex' and r['kind'] == 'etf' and r['symbol'] not in etfs:
        excluded.append(dict(r, reason='Not in TPEx current ETF product directory'))
    elif r['symbol'] == '7848' and DAY < r['listed_on']:
        # TPEx announcement: transfer AND emerging termination effective 11/16.
        active.append(dict(r, market='emerging', listed_on='2025-07-29'))
    elif r['listed_on'] > DAY:
        excluded.append(dict(r, reason='Future listing'))
    else:
        active.append(r)
assert len({r['symbol'] for r in active}) == len(active)
assert {r['symbol'] for r in active if r['market'] == 'tpex' and r['kind'] == 'etf'} == etfs
counts = collections.Counter((r['market'], r['kind']) for r in active)
snapshot = dict(as_of=DAY, total=len(active), scope='ordinary stocks including innovation board, and ETFs',
                markets=[dict(market=m, kind=k, count=n) for (m, k), n in sorted(counts.items())],
                sources=['https://isin.twse.com.tw/isin/C_public.jsp?strMode='+str(n) for n in (2, 4, 5)] +
                        ['https://info.tpex.org.tw/api/etf?lang=zh-tw', 'https://mis.tpex.org.tw/ib150news.aspx'],
                symbols=sorted(r['symbol'] for r in active), excluded=excluded)
assert snapshot['total'] == 2724
official = set(snapshot['symbols'])
assert {r['symbol'] for r in local if not r['delisted_on']} <= official
assert official - {r['symbol'] for r in local if not r['delisted_on']} == {'8908', '7967'}
(OUT / 'verified-current.json').write_text(json.dumps(active, ensure_ascii=False, indent=2), encoding='utf-8')
(OUT / 'summary.json').write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding='utf-8')
def literal(value):
    return "'" + json.dumps(value, ensure_ascii=False).replace("'", "''") + "'::jsonb"

sql = """\\set ON_ERROR_STOP on
BEGIN;
-- Clear only the verified transfer's obsolete termination flag. Retain all prices.
UPDATE instruments SET delisted_on=NULL,updated_at=now()
WHERE symbol='8908' AND market='twse' AND delisted_on='2026-10-16';
INSERT INTO instruments(symbol,name,market,kind,listed_on)
VALUES('7967','旭電馳*','emerging','stock','2026-11-13') ON CONFLICT(symbol) DO NOTHING;
INSERT INTO market_periods(symbol,market,from_date,source)
VALUES('7967','emerging','2026-11-13','official-listing-audit') ON CONFLICT DO NOTHING;
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
VALUES('7967','listing','2026-11-13','2026-11-15','official-listing-audit','7967:2026-11-13',
'https://mis.tpex.org.tw/ib150news.aspx','櫃買公告 115/11/13 旭電馳* 開始興櫃交易','{}') ON CONFLICT DO NOTHING;
"""
sql += "INSERT INTO settings(key,value) VALUES('official_listing_audit'," + literal(snapshot) + ") ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now();\n"
sql += """-- Fail atomically if the reconciled local active universe differs from evidence.
DO $$ BEGIN
 IF EXISTS(
  (SELECT symbol FROM instruments WHERE kind IN ('stock','etf') AND (listed_on IS NULL OR listed_on<='2026-11-15') AND (delisted_on IS NULL OR delisted_on>'2026-11-15')
   EXCEPT SELECT jsonb_array_elements_text(value->'symbols') FROM settings WHERE key='official_listing_audit')
  UNION ALL
  (SELECT jsonb_array_elements_text(value->'symbols') FROM settings WHERE key='official_listing_audit'
   EXCEPT SELECT symbol FROM instruments WHERE kind IN ('stock','etf') AND (listed_on IS NULL OR listed_on<='2026-11-15') AND (delisted_on IS NULL OR delisted_on>'2026-11-15'))
 ) THEN RAISE EXCEPTION 'Official/local listing mismatch'; END IF;
END $$;
COMMIT;
"""
(OUT / 'apply.sql').write_text(sql, encoding='utf-8')
print(json.dumps(dict(total=snapshot['total'], markets=snapshot['markets']), ensure_ascii=False))
