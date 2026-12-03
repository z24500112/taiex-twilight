"""Use the exchange's annual registration table as dated listing evidence."""
import datetime
import json
from pathlib import Path

root=Path(__file__).resolve().parents[1]/'reports'
audit=json.loads((root/'20261107-history-audit-interim.json').read_text(encoding='utf-8-sig'))
wanted={x['symbol'] for x in audit['leading_history_unknown'] if x['listed_on'] is None and x['kind']=='stock'}
records={}
for year in range(2021,2027):
    f=json.loads((root/f'20261107-emerging-listings-{year}.json').read_text(encoding='utf-8-sig'))
    for row in f['body']['tables'][0]['data']:
        symbol=row[1]
        if symbol not in wanted:continue
        y,m,d=map(int,row[3].split('/'))
        day=datetime.date(y+1911,m,d).isoformat()
        if day>'2026-11-06':continue
        records.setdefault(symbol,[]).append({'symbol':symbol,'date':day,'url':f['url'],
          'evidence':{'fields':f['body']['tables'][0]['fields'],'row':row,'audit':'20261107',
          'scope':'櫃買中心歷年登錄興櫃資料；不以轉上市櫃日期作為初始登錄日期'}})
events=[items[0] for items in records.values() if len({x['date'] for x in items})==1]
ambiguous={s:items for s,items in records.items() if len({x['date'] for x in items})!=1}
(root/'20261107-emerging-listing-history-plan.json').write_text(json.dumps({'events':events,'ambiguous':ambiguous},ensure_ascii=False,indent=2),encoding='utf-8')
literal="'"+json.dumps(events,ensure_ascii=False).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT * FROM jsonb_to_recordset({literal}::jsonb)
AS e(symbol text,date date,url text,evidence jsonb);
CREATE TEMP TABLE accepted AS SELECT e.* FROM candidates e JOIN instruments i USING(symbol)
WHERE i.kind='stock' AND (i.listed_on IS NULL OR i.listed_on=e.date)
AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date<e.date);
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'listing',date,'2026-11-07','tpex-emerging-history-listing',symbol||':'||date,url,
'櫃買中心歷年登錄興櫃表所列日期；保留後續轉板紀錄',evidence FROM accepted
ON CONFLICT(source,source_key) DO NOTHING;
UPDATE instruments i SET listed_on=e.date,updated_at=now() FROM accepted e
WHERE i.symbol=e.symbol AND i.listed_on IS NULL;
SELECT jsonb_pretty(jsonb_build_object('accepted',(SELECT jsonb_agg(to_jsonb(a)-'evidence') FROM accepted a),
'rejected',(SELECT jsonb_agg(to_jsonb(c)-'evidence') FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM accepted a WHERE a.symbol=c.symbol))));
COMMIT;
"""
(root/'20261107-emerging-listing-history-import.sql').write_text(sql,encoding='utf-8')
print('Unambiguous historical listing proposals:',len(events),'ambiguous:',len(ambiguous))
