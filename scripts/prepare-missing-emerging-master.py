"""Prepare an idempotent master/evidence repair and targeted history jobs."""
import datetime as dt
import json
import re
from pathlib import Path

root=Path(__file__).resolve().parents[1]
out=root/'reports'
def read(p):return json.loads(p.read_text(encoding='utf-8-sig'))
def literal(v):return "'"+json.dumps(v,ensure_ascii=False).replace("'","''")+"'"
def date(text):
    m=re.search(r'(\d{2,4})[年/](\d+)[月/](\d+)',text)
    if not m:raise ValueError(text)
    y,mo,d=map(int,m.groups()); return dt.date(y+1911 if y<1911 else y,mo,d).isoformat()
events=[]; candidates={}; listings={}
for path in sorted(out.glob('20261107-emerging-listings-*.json')):
    raw=read(path)
    for table in raw['body'].get('tables',[]):
        for row in table.get('data',[]):
            if len(row)<4 or not re.fullmatch(r'\d{4}',str(row[1])):continue
            listings.setdefault(str(row[1]),[]).append({'date':date(row[3]),'name':row[2],'url':raw['url'],'row':row})
for key,record in read(out/'20261107-missing-emerging-master-evidence.json').items():
    if 'body' not in record:raise ValueError('Unresolved evidence: '+key)
    detail=record['body']['data']; subject=detail['subject']
    kind='delisting' if record['label']=='terminations' else 'suspension'
    start=date(re.search(r'自\d+年\d+月\d+日起',subject)[0])
    for symbol in record['symbols']:
        if kind=='delisting':
            name=re.search(r'終止與(.+?)[（(]股票代號',subject)[1]
            options=[l for l in listings.get(symbol,[]) if l['date']<start]
            if not options or (len(options)>1 and any(o['date']>='2021-08-11' for o in options)):
                raise ValueError(f'{symbol}: ambiguous listing evidence {options}')
            # Multiple old registrations can exist after a historic re-listing.
            # The latest pre-window official registration covers this audit;
            # retain all earlier rows as evidence, without inventing that interval.
            listing=max(options,key=lambda o:o['date']) | {'earlier_registration_evidence':options[:-1] if len(options)>1 else []}
            candidates[symbol]={'symbol':symbol,'name':listing['name'],'full_name':name,'listed_on':listing['date'],'delisted_on':start}
            events.append({'symbol':symbol,'kind':'listing','start_date':listing['date'],'key':symbol+':listing',
                           'url':listing['url'],'reason':'依櫃買中心歷年興櫃登錄表補建初始掛牌日期','evidence':listing})
        events.append({'symbol':symbol,'kind':kind,'start_date':start,'key':key+':'+symbol,
                       'url':'https://www.tpex.org.tw'+detail['downHtml'],
                       'reason':subject,'evidence':record})
catalog=[]
metadata=read(root/'internal/provider/catalog_metadata.json')
for line in (root/'internal/provider/catalog.go').read_text(encoding='utf-8').splitlines():
    match=re.search(r'ID: "([^"]+)"',line)
    if not match or any(x in line for x in ['OnDemand: true','Global: true','ETFOnly: true']):continue
    ds=match[1]; since=metadata.get(ds,{}).get('since','')
    catalog.append((ds,since))
items=[]
for c in candidates.values():
    end=(dt.date.fromisoformat(c['delisted_on'])-dt.timedelta(days=1)).isoformat()
    for ds,since in catalog:
        start=max('2021-08-11',c['listed_on'],since or '1900-01-01')
        if ds in ['TaiwanStockMonthPrice','TaiwanStockMonthRevenue']:start=start[:7]+'-01'
        if ds in ['TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements']:start=max(c['listed_on'],'2021-06-30')
        if start<=end:items.append({'symbol':c['symbol'],'dataset':ds,'start':start,'end':end})
plan={'instruments':list(candidates.values()),'events':events,'items':items}
(out/'20261107-missing-emerging-master-plan.json').write_text(json.dumps(plan,ensure_ascii=False,indent=2),encoding='utf-8')
sql=f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE master_candidates AS SELECT * FROM jsonb_to_recordset({literal(list(candidates.values()))}::jsonb)
AS c(symbol text,name text,full_name text,listed_on date,delisted_on date);
INSERT INTO instruments(symbol,name,market,kind,listed_on,delisted_on)
SELECT symbol,name,'emerging','stock',listed_on,delisted_on FROM master_candidates ON CONFLICT DO NOTHING;
DO $guard$ BEGIN IF EXISTS(SELECT 1 FROM master_candidates c JOIN instruments i USING(symbol)
WHERE (i.market,i.kind,i.listed_on,i.delisted_on) IS DISTINCT FROM ('emerging','stock',c.listed_on,c.delisted_on))
THEN RAISE EXCEPTION 'Existing master conflicts with official evidence'; END IF; END $guard$;
INSERT INTO market_periods(symbol,market,from_date,to_date,source)
SELECT symbol,'emerging',listed_on,delisted_on-1,'tpex-historical-master-audit' FROM master_candidates ON CONFLICT DO NOTHING;
DO $guard$ BEGIN IF EXISTS(SELECT 1 FROM jsonb_to_recordset({literal(events)}::jsonb)
AS e(symbol text,kind text,start_date date) JOIN prices p ON p.symbol=e.symbol
WHERE e.kind='suspension' AND p.date>=e.start_date AND p.volume>0 AND p.close>0)
THEN RAISE EXCEPTION 'Proposed suspension conflicts with positive trades'; END IF; END $guard$;
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,kind,start_date,'2026-11-07','tpex-historical-master-audit',key,url,reason,evidence
FROM jsonb_to_recordset({literal(events)}::jsonb) AS e(symbol text,kind text,start_date date,key text,url text,reason text,evidence jsonb)
ON CONFLICT(source,source_key) DO NOTHING;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{{"purpose":"missing-emerging-master-history-20261107","start":"2021-08-11","end":"2024-03-29"}}',
'{{"prepared":true}}',{len(items)},'補回已終止興櫃標的的歷史行情、籌碼與財務資料'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='missing-emerging-master-history-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,p.dataset,p.symbol,p.start::date,p."end"::date FROM jsonb_to_recordset({literal(items)}::jsonb)
AS p(symbol text,dataset text,start text,"end" text) CROSS JOIN jobs j
WHERE j.params->>'purpose'='missing-emerging-master-history-20261107' ON CONFLICT DO NOTHING;
UPDATE jobs j SET total=(SELECT count(*) FROM job_items WHERE job_id=j.id) WHERE params->>'purpose'='missing-emerging-master-history-20261107';
SELECT jsonb_build_object('new_historical_symbols',(SELECT count(*) FROM master_candidates),'job_id',id,'items',total)
FROM jobs WHERE params->>'purpose'='missing-emerging-master-history-20261107';
COMMIT;
"""
(out/'20261107-missing-emerging-master-import.sql').write_text(sql,encoding='utf-8')
print('historical instruments',len(candidates),'events',len(events),'queries',len(items))
for c in candidates.values():print(c['symbol'],c['listed_on'],c['delisted_on'])
