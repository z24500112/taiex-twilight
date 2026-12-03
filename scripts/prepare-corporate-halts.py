"""Read explicit corporate-action stop/termination dates from cached exchanges."""
import html
import json
import re
from datetime import date
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
DAY = r'(\d{3,4})年(\d{1,2})月(\d{1,2})日'

def iso(match):
    y,m,d=map(int,match.groups()[-3:])
    return date(y+1911 if y<1911 else y,m,d).isoformat()

events=[]
for market in ['twse','tpex']:
    data=json.loads((root/f'20261107-{market}-event-details.json').read_text(encoding='utf-8-sig'))
    for key,record in data.items():
        if 'body' not in record:continue
        if market=='twse':
            r=record['body']['data'][0];title,body=r[3],r[5]
            start=re.search(r'(?:停止買賣開始日期|舊股票停止在市場買賣日期)[：:]\s*(?:自)?(?:民國)?'+DAY,body)
            end=re.search(r'(?:^|\n)[一二三四五六七八九十]+、終止上市(?:暨停止公開發行)?日期[^：:\n]*[：:]\s*(?:民國)?'+DAY,body)
            if not end:end=re.search(r'將自'+DAY+r'起終止上市',body)
        else:
            r=record['body']['data'];title=r['subject'];body=html.unescape(re.sub('<[^>]+>','',r['content']))
            start=re.search(r'停止櫃檯買賣(?:開始)?日期[：:]\s*(?:民國)?'+DAY,body)
            end=re.search(r'終止櫃檯買賣(?:暨停止公開發行)?日[：:]\s*(?:民國)?'+DAY,body)
        codes=re.findall(r'(?:股票|公司|證券)?代號[：:]\s*(\d{4,6}[A-Z]?)(?!\d)',title)
        if not codes or not start or not end or not iso(start)<iso(end):continue
        # First named issuer is the old stock. A new holding company mentioned
        # later in the title is not assigned the former issuer's suspension.
        symbol=codes[0]
        events.append({'symbol':symbol,'start_date':iso(start),'end_date':iso(end),
                       'source_key':market+':'+key+':'+symbol,'url':record['url'],
                       'reason':'企業併購／股份轉換等終止交易前停止買賣，依官方明列日期',
                       'evidence':{'title':title,'announcement':body,'audit':'20261107'}})
(root/'20261107-corporate-halts-plan.json').write_text(json.dumps(events,ensure_ascii=False,indent=2),encoding='utf-8')
payload="'"+json.dumps(events,ensure_ascii=False).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT e.*,i.delisted_on FROM jsonb_to_recordset({payload}::jsonb)
 AS e(symbol text,start_date date,end_date date,source_key text,url text,reason text,evidence jsonb)
 JOIN instruments i USING(symbol);
CREATE TEMP TABLE accepted AS SELECT * FROM candidates e WHERE end_date=delisted_on
 AND NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date>=e.start_date AND p.date<e.end_date AND p.volume>0 AND p.close>0);
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'suspension',start_date,'2026-11-07','official-corporate-actions-reviewed',source_key,url,reason,
 evidence||jsonb_build_object('verified_termination',end_date,'not_resumption',true) FROM accepted
ON CONFLICT(source,source_key) DO UPDATE SET evidence=excluded.evidence,url=excluded.url,revision=nextval('data_revision_seq'),fetched_at=now()
WHERE (instrument_events.evidence,instrument_events.url) IS DISTINCT FROM (excluded.evidence,excluded.url);
SELECT jsonb_pretty(jsonb_build_object('accepted',(SELECT jsonb_agg(to_jsonb(a)-'evidence') FROM accepted a),
 'rejected',(SELECT jsonb_agg(to_jsonb(c)-'evidence') FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM accepted a WHERE a.source_key=c.source_key))));
COMMIT;
"""
(root/'20261107-corporate-halts-import.sql').write_text(sql,encoding='utf-8')
print('Prepared',len(events),'explicit corporate suspension intervals')
