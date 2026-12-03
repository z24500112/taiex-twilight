"""Fill missing ETF listing dates from the official ISIN directory only.

Do not overwrite stock IPO/transfer dates or hide contradictory trading history.
"""
import json,re
from datetime import date
from pathlib import Path
from bs4 import BeautifulSoup

ROOT=Path(__file__).resolve().parents[1]/'reports'
rows=[]
for market,mode in [('twse',2),('tpex',4)]:
    page=BeautifulSoup((ROOT/f'20261107-isin-{market}.html').read_text(encoding='utf-8'),'html.parser')
    for tr in page.select('tr'):
        cells=[c.get_text(' ',strip=True) for c in tr.find_all(['td','th'],recursive=False)]
        if len(cells)!=7:continue
        code=re.match(r'^([A-Z0-9]{4,6})\s',cells[0])
        if not code or not re.fullmatch(r'\d{4}/\d{2}/\d{2}',cells[2]):continue
        issued=date.fromisoformat(cells[2].replace('/','-')).isoformat()
        rows.append({'symbol':code[1],'market':market,'listing':issued,'url':f'https://isin.twse.com.tw/isin/C_public.jsp?strMode={mode}','evidence':cells})
payload="'"+json.dumps(rows,ensure_ascii=False).replace("'","''")+"'"
sql=f'''\\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE candidates AS SELECT r.* FROM jsonb_to_recordset({payload}::jsonb)
 AS r(symbol text,market text,listing date,url text,evidence jsonb)
 JOIN instruments i USING(symbol) WHERE i.kind='etf' AND i.market=r.market AND r.listing<='2026-11-06';
CREATE TEMP TABLE eligible AS SELECT * FROM candidates c
 WHERE NOT EXISTS(SELECT 1 FROM prices p WHERE p.symbol=c.symbol AND p.date<c.listing);
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'listing',listing,'2026-11-07','isin-etf-listing',market||':'||symbol||':'||listing::text,url,
 '證交所國際證券辨識號碼目錄所載 ETF 掛牌日',jsonb_build_object('row',evidence,'market',market,'audit','20261107')
 FROM eligible ON CONFLICT(source,source_key) DO NOTHING;
WITH changed AS(UPDATE instruments i SET listed_on=e.listing FROM eligible e WHERE e.symbol=i.symbol AND i.listed_on IS NULL RETURNING i.symbol)
SELECT jsonb_pretty(jsonb_build_object('updated',(SELECT count(*) FROM changed),'verified',(SELECT count(*) FROM eligible),
 'conflicting_prior_prices',(SELECT jsonb_agg(to_jsonb(c)) FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM eligible e WHERE e.symbol=c.symbol))));
COMMIT;
'''
(ROOT/'20261107-etf-listing-import.sql').write_text(sql,encoding='utf-8')
print('Official securities parsed:',len(rows))
