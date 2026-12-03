\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE proposals(symbol text,date date,url text,evidence jsonb);
INSERT INTO proposals VALUES
('00906','2022-05-17','https://www.twse.com.tw/staticFiles/news/news/tsecnews/ff8080817d22b9cb0180bcca88630b2d.pdf',
 '{"issuer":"臺灣證券交易所","publication_date":"2022-05-13","title":"大華銀投信募集發行之大華元宇宙科技50 ETF，將於5月17日掛牌上市","listing_date":"2022-05-17","audit":"20261107"}'),
('00925','2023-04-18','https://investoredu.twse.com.tw/FileSystem/FileUpload/7c6a1769-0b01-41bd-8014-db0fd561177e.pdf',
 '{"issuer":"臺灣證券交易所","publication_date":"2023-04-14","title":"新光投信募集發行之新光標普電動車ETF，將於4月18日掛牌上市","listing_date":"2023-04-18","audit":"20261107"}');
DO $guard$ BEGIN
 IF EXISTS(SELECT 1 FROM proposals e JOIN prices p ON p.symbol=e.symbol AND p.date<e.date)
 OR EXISTS(SELECT 1 FROM proposals e JOIN instruments i USING(symbol) WHERE i.kind<>'etf' OR (i.listed_on IS NOT NULL AND i.listed_on<>e.date))
 THEN RAISE EXCEPTION 'ETF listing proposal conflicts with saved history'; END IF;
END $guard$;
INSERT INTO instrument_events(symbol,kind,start_date,observed_on,source,source_key,url,reason,evidence)
SELECT symbol,'listing',date,'2026-11-07','twse-etf-historical-listing',symbol,url,'證交所歷史 ETF 掛牌新聞稿；保留已終止基金歷史',evidence FROM proposals
ON CONFLICT(source,source_key) DO NOTHING;
UPDATE instruments i SET listed_on=e.date,updated_at=now() FROM proposals e WHERE i.symbol=e.symbol AND i.listed_on IS NULL;
SELECT jsonb_pretty(jsonb_agg(to_jsonb(p))) FROM proposals p;
COMMIT;
