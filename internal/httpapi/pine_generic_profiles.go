package httpapi

// Profile fields of issuers without registered disclosures. The registered
// sources stay in pine_profile_shares.go and pine_shareholders.go.

// pineGenericProfileShares gives an issuer without a registered disclosure its
// shares outstanding from the latest balance sheet visible on the analysis
// date: ordinary share capital at the NT$10 par, less the shares held by the
// issuer and its subsidiaries, with the six significant digits of the
// registered series. A statement is visible once its statutory filing
// deadline has passed or the site stored it before that date.
const pineGenericProfileShares = `(
  SELECT (round(s.ordinary/10, 5-floor(log(s.ordinary/10))::int) - s.treasury)::float8
  FROM (
    SELECT r.date,
      max((r.payload->>'value')::numeric) FILTER (WHERE r.payload->>'type'='OrdinaryShare') AS ordinary,
      COALESCE(max((r.payload->>'value')::numeric) FILTER (
        WHERE r.payload->>'type'='NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'),0) AS treasury
    FROM dataset_records r
    WHERE r.dataset='TaiwanStockBalanceSheet' AND r.symbol=i.symbol AND i.kind='stock'
      AND r.payload->>'type' IN ('OrdinaryShare','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries')
      AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($5::jsonb) AS f(symbol text) WHERE f.symbol=i.symbol)
      AND (r.fetched_at < ((NULLIF($2,'')::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') OR
        CASE extract(month FROM r.date)::int
          WHEN 3 THEN make_date(extract(year FROM r.date)::int,5,15)
          WHEN 6 THEN make_date(extract(year FROM r.date)::int,8,14)
          WHEN 9 THEN make_date(extract(year FROM r.date)::int,11,14)
          WHEN 12 THEN make_date(extract(year FROM r.date)::int+1,3,31)
        END <= NULLIF($2,'')::date)
    GROUP BY r.date
  ) s WHERE s.ordinary>0 ORDER BY s.date DESC LIMIT 1)`

// pineGenericShareholders gives an issuer without a registered disclosure the
// holder count of its latest weekly shareholding distribution on or before the
// analysis date. TradingView reports the annual-report count, so the values
// differ between annual reports.
const pineGenericShareholders = `(
	SELECT (r.payload->>'people')::bigint FROM dataset_records r
	WHERE r.dataset='TaiwanStockHoldingSharesPer' AND r.symbol=i.symbol AND i.kind='stock'
		AND r.payload->>'HoldingSharesLevel'='total' AND jsonb_typeof(r.payload->'people')='number'
		AND r.date<=NULLIF($2,'')::date
		AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset($4::jsonb) AS f(symbol text) WHERE f.symbol=i.symbol)
	ORDER BY r.date DESC, r.revision DESC LIMIT 1)`

// pineIndustryCategory is the issuer's latest exchange industry category.
const pineIndustryCategory = `(
	SELECT r.payload->>'industry_category' FROM dataset_records r
	WHERE r.dataset='TaiwanStockInfo' AND r.symbol=i.symbol AND COALESCE(r.payload->>'industry_category','')<>''
		AND r.payload->>'industry_category' NOT IN ('電子工業','其他')
	ORDER BY r.date DESC, r.revision DESC LIMIT 1)`

// pineInsiderFloat is syminfo.shares_outstanding_float: the total shares
// outstanding less what the issuer's insiders hold with their related parties
// (directors, supervisors, managers, major shareholders and the
// representatives of juristic directors, each person counted once) in the
// latest monthly report published by the analysis date and at most four
// months old. TradingView multiplies the total by a float ratio rounded to six
// decimal places (2330: 0.933188), so the ratio is rounded alike. Its ratios
// come from FactSet and may lag a capital change: GlobalWafers' 47.2113%
// closely held is its insiders' share of the 478,113,725 shares before the
// 2026-10-14 increase. sh.total is the instrument's shares outstanding total.
// A month backfilled from MOPS's history has only an estimated report date and
// is not used: the float stays what the open data gave on each day.
const pineInsiderFloat = `(
	SELECT sh.total*round(1-(r.payload->>'held')::numeric/sh.total::numeric,6)::float8
	FROM dataset_records r
	WHERE r.dataset='MOPSInsiderHoldings' AND r.symbol=i.symbol AND i.kind='stock' AND r.record_key='holdings'
		AND sh.total>0 AND jsonb_typeof(r.payload->'held')='number' AND (r.payload->>'held')::numeric<=sh.total::numeric
		AND (r.payload->>'published_on')::date<=NULLIF($2,'')::date
		AND NOT COALESCE((r.payload->>'published_estimated')::boolean,false)
		AND r.date>=NULLIF($2,'')::date-interval '4 months'
	ORDER BY r.date DESC, r.revision DESC LIMIT 1)`
