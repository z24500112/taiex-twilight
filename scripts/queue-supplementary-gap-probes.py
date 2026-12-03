"""Recheck applicable-looking omissions and representative first-day prices."""
import json
from pathlib import Path
root=Path(__file__).resolve().parents[1]/'reports'
data=json.loads((root/'20261107-supplementary-coverage-audit-classified.json').read_text(encoding='utf-8-sig'))
items=[]
for r in data['gaps']:
    if not r['reason'].startswith('已有正式行情'):continue
    if r['dataset'] not in ('TaiwanStockPriceAdj','TaiwanStockMarketValue','TaiwanStockPER'):continue
    items.append({'symbol':r['symbol'],'dataset':r['dataset'],'start_date':min(r['missing_dates']),'end_date':max(r['missing_dates'])})
items.extend({'symbol':s,'dataset':'TaiwanStockPriceAdj','start_date':d,'end_date':d}
 for s,d in [('00400A','2026-04-09'),('00401A','2026-04-10')])
literal="'"+json.dumps(items).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{{"purpose":"supplementary-gap-audit-20261107","start":"2021-11-07","end":"2026-11-06"}}',
'{{"prepared":true}}',{len(items)},'逐股核對還原價、估值及市值候選缺日'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='supplementary-gap-audit-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,p.dataset,p.symbol,p.start_date,p.end_date FROM jsonb_to_recordset({literal}::jsonb)
 AS p(symbol text,dataset text,start_date date,end_date date)
CROSS JOIN jobs j WHERE j.params->>'purpose'='supplementary-gap-audit-20261107' ON CONFLICT DO NOTHING;
UPDATE jobs j SET total=(SELECT count(*) FROM job_items WHERE job_id=j.id)
WHERE j.params->>'purpose'='supplementary-gap-audit-20261107';
SELECT jsonb_build_object('id',id,'items',total) FROM jobs WHERE params->>'purpose'='supplementary-gap-audit-20261107';
COMMIT;
"""
(root/'20261107-supplementary-gap-queue.sql').write_text(sql,encoding='utf-8')
print('Supplementary source queries:',len(items))
