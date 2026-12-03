-- An audit of an earlier healthy date is not a repair that happened before
-- the case's first actual gap. Retain checks for provenance but bound visibility.
UPDATE quality_cases c SET first_date=q.first_date
FROM (SELECT symbol,min(date) first_date FROM quality_checks
 WHERE category NOT IN ('resolved','pending_recalculation') GROUP BY symbol) q
WHERE c.symbol=q.symbol AND c.origin='automatic' AND c.first_date<q.first_date;
