"""Expand successful per-stock holding-level repairs to all candidate stocks."""
import json
from datetime import date, timedelta
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
audit = json.loads((root / '20261107-period-coverage-audit.json').read_text(encoding='utf-8-sig'))
probes = json.loads((root / '20261107-period-gap-probe-plan.json').read_text(encoding='utf-8'))
checked = {r['symbol'] for r in probes['items'] if r['dataset'] == 'TaiwanStockHoldingSharesPer'}
groups = {}
for row in audit['gaps']:
    if row['dataset'] == 'TaiwanStockHoldingSharesPer' and row['symbol'] not in checked:
        groups.setdefault(row['symbol'], set()).update(row['missing_periods'])
items = [{'symbol': s,
          'start_date': (date.fromisoformat(min(d)) - timedelta(days=4)).isoformat(),
          'end_date': (date.fromisoformat(max(d)) + timedelta(days=2)).isoformat()}
         for s, d in sorted(groups.items())]
targets = [{'symbol': s, 'date': d} for s, days in sorted(groups.items()) for d in sorted(days)]
(root / '20261107-holding-gap-plan.json').write_text(json.dumps({'items': items, 'targets': targets}, indent=2), encoding='utf-8')
literal = "'" + json.dumps(items) + "'"
sql = f"""\set ON_ERROR_STOP on
BEGIN;
INSERT INTO jobs(kind,params,checkpoint,total,message)
SELECT 'datasets','{{"purpose":"holding-gap-repair-20261107","start":"2021-11-07","end":"2026-11-06"}}',
'{{"prepared":true}}',{len(items)},'逐股補抓持股分級缺期；保留來源仍未提供的期間'
WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE params->>'purpose'='holding-gap-repair-20261107');
INSERT INTO job_items(job_id,dataset,symbol,start_date,end_date)
SELECT j.id,'TaiwanStockHoldingSharesPer',p.symbol,p.start_date,p.end_date FROM jsonb_to_recordset({literal}::jsonb)
AS p(symbol text,start_date date,end_date date) CROSS JOIN jobs j
WHERE j.params->>'purpose'='holding-gap-repair-20261107'
AND NOT EXISTS(SELECT 1 FROM job_items existing WHERE existing.job_id=j.id) ON CONFLICT DO NOTHING;
SELECT jsonb_build_object('id',id,'total',total) FROM jobs WHERE params->>'purpose'='holding-gap-repair-20261107';
COMMIT;
"""
(root / '20261107-holding-gap-queue.sql').write_text(sql, encoding='utf-8')
# Include the original 13 probes so the final total is not understated.
targets += [{'symbol': r['symbol'], 'date': r['date']} for r in probes['targets'] if r['dataset'] == 'TaiwanStockHoldingSharesPer']
literal = "'" + json.dumps(targets) + "'"
capture = f"""\set ON_ERROR_STOP on
CREATE TEMP TABLE targets AS SELECT DISTINCT * FROM jsonb_to_recordset({literal}::jsonb) AS p(symbol text,date date);
CREATE TEMP TABLE present AS SELECT DISTINCT r.symbol,(date_trunc('week',r.date)+interval '4 days')::date date
FROM dataset_records r WHERE dataset='TaiwanStockHoldingSharesPer' AND r.symbol IN(SELECT symbol FROM targets)
AND r.date BETWEEN '2021-11-01' AND '2026-11-06';
CREATE UNIQUE INDEX ON present(symbol,date);
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),'targets',(SELECT count(*) FROM targets),
'recovered_periods',(SELECT count(*) FROM targets p JOIN present r USING(symbol,date)),
'recovered_symbols',(SELECT count(DISTINCT p.symbol) FROM targets p JOIN present r USING(symbol,date)),
'remaining_periods',(SELECT count(*) FROM targets p WHERE NOT EXISTS(SELECT 1 FROM present r WHERE r.symbol=p.symbol AND r.date=p.date))));
"""
(root / '20261107-capture-holding-gap-result.sql').write_text(capture, encoding='utf-8')
print(f'{len(items)} remaining stock queries')
