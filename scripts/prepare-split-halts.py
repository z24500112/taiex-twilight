"""Import only explicit stop AND restart dates in full official action notices."""
import html,json,re
from datetime import date
from pathlib import Path

root=Path(__file__).resolve().parents[1]/'reports'
DAY=r'(\d{3,4})年(\d{1,2})月(\d{1,2})日'
def iso(match):
    y,m,d=map(int,match.groups()[:3])
    return date(y+1911 if y<1911 else y,m,d).isoformat()

events=[];skipped=[]
records=json.loads((root/'20261107-corporate-action-details.json').read_text(encoding='utf-8'))
for key,v in records.items():
    if 'body' not in v:skipped.append({'key':key,'reason':'full announcement unavailable'});continue
    data=v['body']['data']
    if v['market']=='twse':title,body=data[0][3],data[0][5]
    else:title,body=data['subject'],html.unescape(re.sub('<[^>]+>','',data['content']))
    codes=re.findall(r'代[號碼][：:]\s*(\d{4,6}[A-Z]?)(?!\d)',title)
    start=re.search(r'(?:停止股票市場買賣日期|受益憑證停止在市場買賣日期)[：:]\s*(?:自)?(?:民國)?'+DAY,body)
    if not start:
        start=re.search(r'(?:公告自|股票自)(?:民國)?'+DAY+r'(?:起)?至\d{3,4}年\d{1,2}月\d{1,2}日(?:止)?[，,]?[，,]?(?:停止該股票市場買賣交易|停止櫃檯買賣交易)',body)
    resume=re.search(r'(?:新股票[^：:\n]*上市開始買賣[^：:\n]*日期|新受益憑證上市開始買賣[^：:\n]*日期|上櫃股票開始買賣日期)[：:]\s*(?:民國)?'+DAY,body)
    if not resume and v['market']=='tpex':
        resume=re.search(r'自(?:民國)?'+DAY+r'起(?:恢復在證券商營業處所買賣|以變更股票面額後之新股票恢復櫃檯買賣)',title+'\n'+body)
    same_schedule = len(set(codes))==2 and '旨揭兩檔ETF反分割比率及相關時程均相同' in body
    if (len(set(codes))!=1 and not same_schedule) or not start or not resume:
        skipped.append({'key':key,'title':title,'reason':'no unambiguous complete dated interval'});continue
    if not '2021-01-01'<=iso(start)<iso(resume) or iso(start)>'2026-11-06':continue
    for symbol in sorted(set(codes)):
        events.append({'symbol':symbol,'start_date':iso(start),'resume_date':iso(resume),'source_key':key+':'+symbol,
                   'url':v['url'],'reason':'股票面額變更／基金分割合併換發期間停止交易，依官方明列停復牌日期',
                   'evidence':{'title':title,'announcement':body,'audit':'20261107'}})
(root/'20261107-split-halts-plan.json').write_text(json.dumps({'events':events,'skipped':skipped},ensure_ascii=False,indent=2),encoding='utf-8')
payload="'"+json.dumps(events,ensure_ascii=False).replace("'","''")+"'"
sql=f"""\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT e.* FROM jsonb_to_recordset({payload}::jsonb)
 AS e(symbol text,start_date date,resume_date date,source_key text,url text,reason text,evidence jsonb)
 JOIN instruments i USING(symbol) WHERE i.kind IN ('stock','etf');
CREATE TEMP TABLE accepted AS SELECT * FROM candidates e
WHERE NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=e.symbol AND p.date>=e.start_date AND p.date<e.resume_date AND p.volume>0 AND p.close>0);
INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'suspension',start_date,resume_date,'2026-11-07','official-splits-reviewed',source_key,url,reason,evidence FROM accepted
ON CONFLICT(source,source_key) DO UPDATE SET start_date=excluded.start_date,resume_date=excluded.resume_date,evidence=excluded.evidence,
 revision=nextval('data_revision_seq'),fetched_at=now()
WHERE (instrument_events.start_date,instrument_events.resume_date,instrument_events.evidence)
 IS DISTINCT FROM(excluded.start_date,excluded.resume_date,excluded.evidence);
SELECT jsonb_pretty(jsonb_build_object('accepted',(SELECT jsonb_agg(to_jsonb(a)-'evidence') FROM accepted a),
'rejected',(SELECT jsonb_agg(to_jsonb(c)-'evidence') FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM accepted a WHERE a.source_key=c.source_key))));
COMMIT;
"""
(root/'20261107-split-halts-import.sql').write_text(sql,encoding='utf-8')
print('Prepared',len(events),'complete official intervals;',len(skipped),'unparsed notices retained')
