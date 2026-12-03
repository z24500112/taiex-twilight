-- Read-only historical coverage audit (temporary tables only).
-- psql -v audit_start=2021-11-07 -v audit_end=2026-11-06 -Atq -f ...
\set ON_ERROR_STOP on
SET statement_timeout='8min';
SET work_mem='64MB';
CREATE TEMP TABLE audit_dates AS SELECT DISTINCT date FROM calendar
 WHERE is_open AND date BETWEEN :'audit_start'::date AND :'audit_end'::date;
CREATE UNIQUE INDEX ON audit_dates(date);
CREATE TEMP TABLE audit_universe AS
 SELECT i.*,p.first_price,p.last_price,s.first_shares,e.current_market_listing,
 greatest(:'audit_start'::date,least(i.listed_on,p.first_price)) AS expected_from,
 least(:'audit_end'::date,coalesce(i.delisted_on,:'audit_end'::date)) AS expected_to
 FROM instruments i
 LEFT JOIN LATERAL(SELECT min(date) AS first_price,max(date) AS last_price FROM prices WHERE symbol=i.symbol)p ON true
 LEFT JOIN LATERAL(SELECT min(date) AS first_shares FROM shares WHERE symbol=i.symbol AND issued>0)s ON true
 LEFT JOIN LATERAL(SELECT min(start_date) AS current_market_listing FROM instrument_events
 WHERE symbol=i.symbol AND kind='listing' AND source=CASE i.market WHEN 'twse' THEN 'twse-companies' WHEN 'tpex' THEN 'tpex-companies' ELSE 'emerging-companies' END)e ON true
 WHERE i.delisted_on IS NULL OR i.delisted_on>=:'audit_start'::date;
CREATE UNIQUE INDEX ON audit_universe(symbol);
CREATE TEMP TABLE audit_daily AS
 SELECT u.symbol,u.name,u.kind,coalesce(p.market,u.market) AS market,d.date,p.date IS NOT NULL AS price_present,
 p.close,p.volume,p.amount,p.source AS price_source,
 i.date IS NOT NULL AS institution_present,
 i.trust_buy IS NOT NULL AND i.trust_sell IS NOT NULL AS trust_present,
 i.foreign_buy IS NOT NULL AND i.foreign_sell IS NOT NULL AS foreign_present,
 i.dealer_buy IS NOT NULL AND i.dealer_sell IS NOT NULL AS dealer_present,
 b.date IS NOT NULL AS broker_present,coalesce(b.confirmed_no_trades,false) AS confirmed_no_trades,
 u.first_shares<=d.date AS shares_present,
 u.listed_on,u.delisted_on,u.first_price,u.last_price,u.current_market_listing
 FROM audit_universe u JOIN audit_dates d ON d.date BETWEEN u.expected_from AND u.expected_to
 LEFT JOIN prices p ON p.symbol=u.symbol AND p.date=d.date
 LEFT JOIN institutional i ON i.symbol=u.symbol AND i.date=d.date
 LEFT JOIN effective_broker_daily b ON b.symbol=u.symbol AND b.date=d.date;
CREATE INDEX ON audit_daily(symbol,date);
ANALYZE audit_daily;
CREATE TEMP TABLE audit_gaps AS
 SELECT a.symbol,a.name,a.market,a.kind,a.date,v.dataset,
 CASE WHEN a.delisted_on IS NOT NULL AND a.date>=a.delisted_on THEN 'termination_boundary'
 WHEN v.dataset='prices' AND EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=a.symbol AND e.kind='suspension'
 AND coalesce(e.start_date,e.observed_on)<=a.date AND (e.resume_date IS NULL OR a.date<e.resume_date)) THEN 'confirmed_suspension'
 WHEN v.dataset IN ('institutions','dealer','shares') AND a.market='emerging' THEN 'emerging_source_gap'
 WHEN v.dataset IN ('institutions','dealer','shares') AND a.date<a.current_market_listing THEN 'before_current_market_listing'
 WHEN v.dataset='dealer' THEN 'dealer_category_unavailable'
 WHEN v.dataset='broker' AND EXISTS(SELECT 1 FROM coverage c WHERE c.symbol=a.symbol
 AND c.dataset IN ('broker','TaiwanStockBrokerDailyConcentration') AND c.source='finmind'
 AND c.status='no_data' AND c.start_date<=a.date AND c.end_date>=a.date) THEN 'provider_no_data'
 WHEN v.dataset='institutions' AND EXISTS(SELECT 1 FROM jobs j JOIN job_items ji ON ji.job_id=j.id
 WHERE j.params->>'purpose'='history-gaps' AND ji.dataset='institutions' AND ji.start_date=a.date AND ji.state='fetched') THEN 'official_also_unlisted'
 WHEN v.dataset='prices' AND a.date<a.current_market_listing AND EXISTS(SELECT 1 FROM jobs j JOIN job_items ji ON ji.job_id=j.id
 WHERE j.params->>'purpose'='history-gaps' AND ji.dataset='emerging_prices' AND ji.start_date=a.date AND ji.state='fetched') THEN 'official_emerging_unavailable'
 WHEN v.dataset='prices' AND a.market IN ('twse','tpex') AND EXISTS(SELECT 1 FROM jobs j JOIN job_items ji ON ji.job_id=j.id
 WHERE j.params->>'purpose'='history-gaps' AND ji.dataset='prices' AND ji.start_date=a.date AND ji.state='fetched') THEN 'official_price_unavailable'
 WHEN v.dataset='prices' AND a.market='emerging' AND EXISTS(SELECT 1 FROM jobs j JOIN job_items ji ON ji.job_id=j.id
 WHERE j.params->>'purpose'='history-gaps' AND ji.dataset='emerging_prices' AND ji.start_date=a.date AND ji.state='fetched') THEN 'official_emerging_unavailable'
 ELSE 'needs_source_check' END AS reason
 FROM audit_daily a CROSS JOIN LATERAL (VALUES
 ('prices',NOT a.price_present),
 ('institutions',a.price_present AND (NOT a.trust_present OR NOT a.foreign_present)),
 ('dealer',a.price_present AND a.institution_present AND NOT a.dealer_present),
 ('broker',a.price_present AND NOT a.broker_present),
 ('shares',a.kind='stock' AND a.price_present AND NOT coalesce(a.shares_present,false))
 )v(dataset,missing) WHERE v.missing;
CREATE INDEX ON audit_gaps(symbol,dataset,date);
SELECT jsonb_pretty(jsonb_build_object(
 'generated_at',now(),'start',:'audit_start','end',:'audit_end',
 'trading_dates',(SELECT count(*) FROM audit_dates),
 'universe',(SELECT jsonb_agg(t) FROM(SELECT market,kind,count(*) AS symbols,count(*) FILTER(WHERE first_price IS NULL) AS no_prices,
 count(*) FILTER(WHERE listed_on IS NULL) AS listing_date_unknown FROM audit_universe GROUP BY market,kind ORDER BY market,kind)t),
 'core_coverage',(SELECT jsonb_agg(t) FROM(SELECT market,kind,count(*) AS expected_stock_days,
 count(*) FILTER(WHERE price_present) AS price_days,count(*) FILTER(WHERE close>0) AS positive_close_days,
 count(*) FILTER(WHERE price_present AND coalesce(close,0)<=0 AND volume=0) AS zero_volume_no_price,
 count(*) FILTER(WHERE price_present AND coalesce(close,0)<=0 AND volume>0) AS source_price_unavailable_with_volume,
 count(*) FILTER(WHERE price_present AND trust_present AND foreign_present) AS institutional_days,
 count(*) FILTER(WHERE price_present AND dealer_present) AS dealer_days,
 count(*) FILTER(WHERE price_present AND broker_present) AS effective_broker_days,
 count(*) FILTER(WHERE confirmed_no_trades) AS confirmed_zero_broker_days,
 count(*) FILTER(WHERE kind='stock' AND price_present AND coalesce(shares_present,false)) AS effective_share_days
 FROM audit_daily GROUP BY market,kind ORDER BY market,kind)t),
 'gaps',(SELECT jsonb_agg(t) FROM(SELECT market,kind,dataset,reason,count(*) AS stock_days,count(DISTINCT symbol) AS symbols,min(date),max(date)
 FROM audit_gaps GROUP BY market,kind,dataset,reason ORDER BY dataset,market,kind,reason)t),
 'gap_ranges',(SELECT jsonb_agg(t) FROM(SELECT symbol,name,market,kind,dataset,reason,min(date) AS start,max(date) AS end,count(*) AS missing_days,
 array_agg(date ORDER BY date) AS dates FROM audit_gaps GROUP BY symbol,name,market,kind,dataset,reason ORDER BY dataset,symbol,reason)t),
 'leading_history_unknown',(SELECT jsonb_agg(t) FROM(SELECT u.symbol,u.name,u.market,u.kind,u.first_price,u.listed_on,u.delisted_on FROM audit_universe u
 WHERE (u.first_price IS NULL OR u.first_price>(SELECT min(date) FROM audit_dates)) AND (u.listed_on IS NULL OR u.listed_on<u.first_price)
 AND EXISTS(SELECT 1 FROM audit_dates d WHERE d.date>=coalesce(u.listed_on,:'audit_start'::date)
 AND d.date<coalesce(u.first_price,:'audit_end'::date+1) AND d.date<coalesce(u.delisted_on,'2999-12-31'::date)
 AND NOT EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=u.symbol AND e.kind='suspension'
 AND coalesce(e.start_date,e.observed_on)<=d.date AND (e.resume_date IS NULL OR d.date<e.resume_date))) ORDER BY symbol)t),
 'notes',jsonb_build_array('Expected stock days start at the earlier of a verified listing date and observed trading history. Earlier history with no listing evidence remains unresolved.',
 'Institution and broker counts use actual price dates. Missing rows are never zero-filled. Shares require a valid dated historical record at or before each day.',
 'Events and on-demand minute/tick data do not require one row for every trading date.')));
