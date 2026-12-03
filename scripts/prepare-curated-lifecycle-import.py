"""Persist reviewed, exact dates from full official announcements missed by their index."""
import json
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]/'reports'
proof=json.loads((ROOT/'20261107-curated-lifecycle-evidence.json').read_text(encoding='utf-8'))
remaining=json.loads((ROOT/'20261107-remaining-corporate-details.json').read_text(encoding='utf-8-sig'))
proof['5371-conversion-stop']=remaining['5371']
specs=[('3073-resume','3073','suspension','2023-02-20','2023-06-21'),
       ('8080-resume','8080','suspension','2023-10-11','2024-01-24'),
       ('8080-resume-2022','8080','suspension','2022-04-07','2022-05-05'),
       ('00793B-termination','00793B','delisting','2026-09-18',None),
       ('00847B-termination','00847B','delisting','2026-10-05',None),
       ('5371-conversion-stop','5371','suspension','2026-08-24',None)]
rows=[{'key':key,'symbol':symbol,'kind':kind,'start':start,'resume':resume,
       'url':proof[key]['url'],'evidence':proof[key],
       'reason':'官方終止櫃檯買賣公告' if kind=='delisting' else ('股份轉換前停止交易；轉換基準日不當成復牌日' if key=='5371-conversion-stop' else '官方停止交易及恢復買賣公告')}
      for key,symbol,kind,start,resume in specs]
payload="'"+json.dumps(rows,ensure_ascii=False).replace("'","''")+"'"
sql=f'''\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT * FROM jsonb_to_recordset({payload}::jsonb)
 AS r(key text,symbol text,kind text,start date,resume date,url text,evidence jsonb,reason text);
DO $guard$ BEGIN
IF EXISTS(SELECT 1 FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM instruments i WHERE i.symbol=c.symbol)
 OR EXISTS(SELECT 1 FROM prices p WHERE p.symbol=c.symbol AND p.date>=c.start AND p.date<coalesce(c.resume,'2999-12-31') AND p.volume>0 AND p.close>0))
THEN RAISE EXCEPTION 'Official lifecycle proposal conflicts with saved trading history'; END IF;
END $guard$;
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,kind,start,resume,'2026-11-07','official-history-reviewed',key,url,reason,evidence FROM candidates
ON CONFLICT(source,source_key) DO NOTHING;
UPDATE instruments i SET delisted_on=c.start,updated_at=now() FROM candidates c WHERE c.symbol=i.symbol AND c.kind='delisting' AND i.delisted_on IS NULL;
SELECT jsonb_pretty(jsonb_agg(to_jsonb(c)-'evidence')) FROM candidates c;
COMMIT;
'''
(ROOT/'20261107-curated-lifecycle-import.sql').write_text(sql,encoding='utf-8')
print('Reviewed official lifecycle records:',len(rows))
