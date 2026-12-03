"""Persist the audited date scope into the existing resumable repair job."""
import datetime
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
probes = json.loads((root / '20261107-emerging-price-gap-probes.json').read_text(encoding='utf-8'))
dates = sorted(probes)
for day in dates:
    assert datetime.date.fromisoformat(day).isoformat() == day
values = ',\n'.join(f"(3430,'emerging_prices','{d}','{d}')" for d in dates)
sql = f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE added AS WITH inserted AS (
 INSERT INTO job_items(job_id,dataset,start_date,end_date) VALUES {values}
 ON CONFLICT DO NOTHING RETURNING id
) SELECT * FROM inserted;
UPDATE jobs SET total=(SELECT count(*) FROM job_items WHERE job_id=3430) WHERE id=3430;
SELECT jsonb_build_object('added',count(*),'scope','official emerging daily price archive') FROM added;
COMMIT;
"""
(root / '20261107-queue-emerging-gaps.sql').write_text(sql, encoding='utf-8')
print(f'Prepared {len(dates)} dated checkpoints; no prices inferred from unavailable values.')
