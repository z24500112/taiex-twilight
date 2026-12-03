\set ON_ERROR_STOP on
SET statement_timeout='3min';
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),
'summary',(SELECT jsonb_agg(t) FROM(SELECT p.market,p.source,count(*) no_positive_close,
 count(*) FILTER(WHERE p.volume>0) active_without_close,
 count(*) FILTER(WHERE p.volume=0) zero_volume_without_close
 FROM prices p WHERE p.date BETWEEN '2021-11-07' AND '2026-11-06' AND (p.close IS NULL OR p.close<=0)
 GROUP BY p.market,p.source ORDER BY p.market,p.source)t),
'violations',(SELECT jsonb_build_object('high_less_than_low',count(*) FILTER(WHERE high<low),
 'close_outside_range',count(*) FILTER(WHERE close>high OR close<low),
 'negative_volume_or_amount',count(*) FILTER(WHERE volume<0 OR amount<0))
 FROM prices WHERE date BETWEEN '2021-11-07' AND '2026-11-06'),
'rows',(SELECT jsonb_agg(t) FROM(SELECT p.symbol,i.name,p.date,p.market,p.volume,p.amount,p.close,p.source
 FROM prices p JOIN instruments i USING(symbol) WHERE p.date BETWEEN '2021-11-07' AND '2026-11-06'
 AND (p.close IS NULL OR p.close<=0) ORDER BY p.symbol,p.date)t)));
