"""Recheck weekly/monthly omissions and representative holding-level gaps."""
import json
from datetime import date, timedelta
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
audit = json.loads((root / '20261107-period-coverage-audit.json').read_text(encoding='utf-8-sig'))
groups = {}
for row in audit['gaps']:
    if row['dataset'] in ('TaiwanStockWeekPrice', 'TaiwanStockMonthPrice'):
        groups.setdefault((row['dataset'], row['symbol']), set()).update(row['missing_periods'])
# The holdings candidate list includes eligibility and historical coverage limits.
# Sample each market and kind without representing those samples as a full repair.
holding = [r for r in audit['gaps'] if r['dataset'] == 'TaiwanStockHoldingSharesPer']
strata = {}
for row in holding:
    strata.setdefault((row['market'], row['kind']), []).append(row)
for rows in strata.values():
    rows.sort(key=lambda r: (-r['periods'], r['symbol']))
    for row in rows[:3]:
        groups.setdefault((row['dataset'], row['symbol']), set()).update(row['missing_periods'])
items = [{'dataset': ds, 'symbol': s, 'start_date': min(dates), 'end_date': max(dates)}
         for (ds, s), dates in sorted(groups.items())]
for item in items:
    if item['dataset'] == 'TaiwanStockHoldingSharesPer':
        item['start_date'] = (date.fromisoformat(item['start_date']) - timedelta(days=4)).isoformat()
        item['end_date'] = (date.fromisoformat(item['end_date']) + timedelta(days=2)).isoformat()
targets = [{'dataset': ds, 'symbol': s, 'date': d}
           for (ds, s), dates in sorted(groups.items()) for d in sorted(dates)]
(root / '20261107-period-gap-probe-plan.json').write_text(
    json.dumps({'items': items, 'targets': targets}, ensure_ascii=False, indent=2), encoding='utf-8')
literal = "'" + json.dumps(items).replace("'", "''") + "'"
sql = f"""\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{{"purpose":"period-gap-probes-20261107","start":"2021-11-07","end":"2026-11-06"}}',
'{{"prepared":true}}',{len(items)},'週月行情缺期重查及持股分級缺期抽查'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='period-gap-probes-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,p.dataset,p.symbol,p.start_date,p.end_date FROM jsonb_to_recordset({literal}::jsonb)
AS p(dataset text,symbol text,start_date date,end_date date) CROSS JOIN jobs j
WHERE j.params->>'purpose'='period-gap-probes-20261107'
AND NOT EXISTS(SELECT 1 FROM job_items existing WHERE existing.job_id=j.id) ON CONFLICT DO NOTHING;
SELECT jsonb_build_object('id',id,'total',total) FROM jobs WHERE params->>'purpose'='period-gap-probes-20261107';
COMMIT;
"""
(root / '20261107-period-gap-probe-queue.sql').write_text(sql, encoding='utf-8')
literal = "'" + json.dumps(targets).replace("'", "''") + "'"
capture = f"""\set ON_ERROR_STOP on
CREATE TEMP TABLE targets AS SELECT * FROM jsonb_to_recordset({literal}::jsonb)
AS p(dataset text,symbol text,date date);
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),
'datasets',(SELECT jsonb_agg(t) FROM(SELECT dataset,count(*) target_periods,count(DISTINCT symbol) symbols,
count(*) FILTER(WHERE EXISTS(SELECT 1 FROM dataset_records r WHERE r.dataset=p.dataset AND r.symbol=p.symbol
AND CASE WHEN p.dataset='TaiwanStockHoldingSharesPer' THEN (date_trunc('week',r.date)+interval '4 days')::date ELSE r.date END=p.date)) recovered
FROM targets p GROUP BY dataset ORDER BY dataset)t)));
"""
(root / '20261107-capture-period-gap-probes.sql').write_text(capture, encoding='utf-8')
print(f'{len(items)} queries, {len(targets)} target periods')
