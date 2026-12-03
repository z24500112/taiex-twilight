"""Target saved candidate gaps without refetching the complete market history."""
import datetime
import json
from pathlib import Path

root=Path(__file__).resolve().parents[1]/'reports'
audit=json.loads((root/'20261107-period-coverage-audit.json').read_text(encoding='utf-8-sig'))
allowed={'TaiwanStockBalanceSheet','TaiwanStockCashFlowsStatement','TaiwanStockFinancialStatements','TaiwanStockMonthRevenue'}
items=[]
missing_periods=[]
for r in audit['gaps']:
    if r['dataset'] not in allowed or not r['reason'].startswith('該期曾有行情'):continue
    dates=[datetime.date.fromisoformat(d) for d in r['missing_periods']]
    if r['dataset']=='TaiwanStockMonthRevenue':
        dates=[(d.replace(day=28)+datetime.timedelta(days=4)).replace(day=1) for d in dates]
    missing_periods.extend({'symbol':r['symbol'],'dataset':r['dataset'],'date':d.isoformat()} for d in dates)
    items.append({'symbol':r['symbol'],'dataset':r['dataset'],'start':min(dates).isoformat(),'end':max(dates).isoformat(),
                  'candidate_periods':r['periods']})
(root/'20261107-financial-gap-plan.json').write_text(json.dumps(items,ensure_ascii=False,indent=2),encoding='utf-8')
literal="'"+json.dumps(items,ensure_ascii=False).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{{"purpose":"financial-gap-audit-20261107","start":"2021-11-07","end":"2026-11-06"}}',
'{{"prepared":true}}',{len(items)},'逐股核對財報與營收候選缺期；不把未公布資料填成零'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='financial-gap-audit-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,p.dataset,p.symbol,p.start::date,p."end"::date FROM jsonb_to_recordset({literal}::jsonb)
 AS p(symbol text,dataset text,start text,"end" text,candidate_periods int)
CROSS JOIN jobs j WHERE j.params->>'purpose'='financial-gap-audit-20261107' ON CONFLICT DO NOTHING;
SELECT jsonb_build_object('id',id,'items',total,'candidate_periods',{sum(r['candidate_periods'] for r in items)})
FROM jobs WHERE params->>'purpose'='financial-gap-audit-20261107';
COMMIT;
"""
(root/'20261107-financial-gap-queue.sql').write_text(sql,encoding='utf-8')
print('Targeted stock/dataset requests:',len(items))
period_literal="'"+json.dumps(missing_periods).replace("'","''")+"'"
capture=f"""\set ON_ERROR_STOP on
CREATE TEMP TABLE target_periods AS SELECT DISTINCT * FROM jsonb_to_recordset({period_literal}::jsonb)
AS p(symbol text,dataset text,date date);
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),'target_periods',(SELECT count(*) FROM target_periods),
'recovered',(SELECT jsonb_agg(t) FROM(SELECT p.dataset,count(DISTINCT(p.symbol,p.date)) periods,count(*) rows
FROM target_periods p JOIN dataset_records r USING(symbol,dataset,date) GROUP BY p.dataset)t),
'remaining',(SELECT count(*) FROM target_periods p WHERE NOT EXISTS(SELECT 1 FROM dataset_records r
 WHERE r.symbol=p.symbol AND r.dataset=p.dataset AND r.date=p.date))));
"""
(root/'20261107-capture-financial-gap-result.sql').write_text(capture,encoding='utf-8')
