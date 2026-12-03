"""Persist a cross-checked notice; identify its mirrored publication honestly."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'reports'
proof = {
    'symbol': '9945', 'start_date': '2023-09-14', 'resume_date': '2023-09-25',
    'announcement_date': '2023-08-30', 'announcement_number': '臺證上一字第1120016029號',
    'reason': '現金減資換發期間停止交易；公告轉載明列停復牌日期，另核對公司股利資料',
    'url': 'https://news.cnyes.com/news/id/5308334',
    'evidence': {
        'notice_type': '證交所公告轉載；不宣稱直接取得原公告 API',
        'notice_title': '潤泰新現金減資換發新股於2023.09.25上市',
        'stop_date': '2023-09-14', 'last_suspended_date': '2023-09-22', 'resume_date': '2023-09-25',
        'corroborating_notice': 'https://www.moneydj.com/kmdj/news/newsviewer.aspx?a=1a45fad6-ef0c-4333-af70-e9c787e9ea44',
        'issuer_announcement': 'https://news.cnyes.com/news/id/5304904/',
        'issuer_dividend_summary': 'https://www.rt-develop.com.tw/upload/2025_07_084/20250708095742ior5bh6vU1.pdf',
        'issuer_summary_scope': '核對減資及相關日期；停止及恢復交易日依公告轉載，不從期貨停止日期推定',
        'official_index_lookup': '目前證交所公告索引查無此則；保留轉載來源與交叉核對限制',
        'audit': '20261107',
    },
}
(root/'20261107-9945-reduction-evidence.json').write_text(json.dumps(proof,ensure_ascii=False,indent=2),encoding='utf-8')
literal="'"+json.dumps(proof,ensure_ascii=False).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE proposal AS SELECT * FROM jsonb_to_record({literal}::jsonb)
AS p(symbol text,start_date date,resume_date date,reason text,url text,evidence jsonb);
DO $guard$ BEGIN
 IF EXISTS(SELECT 1 FROM proposal p JOIN prices x ON x.symbol=p.symbol
  AND x.date>=p.start_date AND x.date<p.resume_date WHERE x.volume>0 AND x.close>0)
 THEN RAISE EXCEPTION 'Reviewed suspension conflicts with trading evidence'; END IF;
END $guard$;
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'suspension',start_date,resume_date,'2026-11-07','official-notice-mirror-reviewed','9945:1120016029',url,reason,evidence FROM proposal
ON CONFLICT(source,source_key) DO NOTHING;
SELECT jsonb_pretty(to_jsonb(p)) FROM proposal p;
COMMIT;
"""
(root/'20261107-9945-reduction-import.sql').write_text(sql,encoding='utf-8')
print('Prepared reviewed 9945 reduction interval with explicit mirror provenance')
