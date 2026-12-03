-- Independent SQL cross-check of Go results. Uses all current-date stocks and
-- the latest revised date per stock/year, to exercise historical denominators.
\set ON_ERROR_STOP on
SET statement_timeout='8min';
CREATE TEMP TABLE check_cases AS
WITH historical AS (
 SELECT DISTINCT ON(symbol,extract(year FROM date)) symbol,date FROM signals
 WHERE profile='finmind' AND rule_id=(SELECT max(id) FROM rules)
 AND evidence->>'algorithm_version'='finmind-15-v3-official-no-trades'
 AND created_at>=(SELECT created_at FROM jobs WHERE id=3425)
 AND date BETWEEN '2021-11-07' AND '2026-11-06'
 ORDER BY symbol,extract(year FROM date),date DESC
), candidates AS (
 SELECT symbol,date FROM historical
 UNION SELECT symbol,date FROM signals WHERE profile='finmind' AND date='2026-11-06'
 AND rule_id=(SELECT max(id) FROM rules)
)
SELECT c.symbol,c.date,s.metrics,s.revision FROM candidates c
JOIN instruments i ON i.symbol=c.symbol AND i.kind='stock'
JOIN LATERAL(SELECT metrics,revision FROM signals s WHERE s.symbol=c.symbol AND s.date=c.date
 AND s.profile='finmind' AND s.rule_id=(SELECT max(id) FROM rules) ORDER BY revision DESC LIMIT 1)s ON true;
CREATE TEMP TABLE check_inputs AS
SELECT c.symbol,c.date,c.metrics,d.date AS day,row_number() OVER(PARTITION BY c.symbol,c.date ORDER BY d.date DESC) n,
p.volume::numeric volume,(b.top_buy-b.top_sell)::numeric broker,(i.trust_buy-i.trust_sell)::numeric trust
FROM check_cases c CROSS JOIN LATERAL(SELECT DISTINCT date FROM calendar WHERE is_open AND date<=c.date ORDER BY date DESC LIMIT 20)d
LEFT JOIN prices p ON p.symbol=c.symbol AND p.date=d.date
LEFT JOIN institutional i ON i.symbol=p.symbol AND i.date=p.date
LEFT JOIN effective_broker_daily b ON b.symbol=p.symbol AND b.date=p.date;
CREATE TEMP TABLE check_expected AS
SELECT a.symbol,a.date,
CASE WHEN count(trust) FILTER(WHERE n<=5)=5 AND sh.issued>0
 THEN sum(trust) FILTER(WHERE n<=5)/sh.issued END e,
CASE WHEN count(broker) FILTER(WHERE n<=10)=10 AND count(volume) FILTER(WHERE n<=10)=10
 THEN sum(broker) FILTER(WHERE n<=10)/nullif(sum(volume) FILTER(WHERE n<=10),0) END m10,
CASE WHEN count(broker)=20 AND count(volume)=20 THEN sum(broker)/nullif(sum(volume),0) END m20
FROM check_inputs a LEFT JOIN LATERAL(SELECT issued FROM shares WHERE symbol=a.symbol AND date<=a.date ORDER BY date DESC LIMIT 1)sh ON true
GROUP BY a.symbol,a.date,sh.issued;
CREATE TEMP TABLE check_comparison AS
SELECT c.symbol,c.date,v.metric,v.expected,v.actual,
 (v.expected IS NULL)<>(v.actual IS NULL) OR coalesce(abs(v.expected-v.actual)>0.0000000001,false) mismatch
FROM check_cases c JOIN check_expected x USING(symbol,date)
CROSS JOIN LATERAL(VALUES ('e',x.e,(c.metrics->>'e')::numeric),
('m10',x.m10,(c.metrics->>'m10')::numeric),('m20',x.m20,(c.metrics->>'m20')::numeric))v(metric,expected,actual);
SELECT jsonb_pretty(jsonb_build_object('generated_at',now(),'cases',(SELECT count(*) FROM check_cases),
'symbols',(SELECT count(DISTINCT symbol) FROM check_cases),
'summary',(SELECT jsonb_agg(t) FROM(SELECT metric,count(*) checked,count(*) FILTER(WHERE expected IS NOT NULL) computable,
count(*) FILTER(WHERE mismatch) mismatches FROM check_comparison GROUP BY metric ORDER BY metric)t),
'mismatches',(SELECT jsonb_agg(t) FROM(SELECT * FROM check_comparison WHERE mismatch ORDER BY symbol,date,metric LIMIT 100)t)));
