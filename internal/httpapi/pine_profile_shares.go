package httpapi

import _ "embed"

//go:embed pine_profile_share_disclosures.json
var pineProfileShareDisclosures string

// A symbol's share count applies to the entire chart as of the analysis date.
// For these observations the issued leg matched six significant digits, with
// treasury shares deducted afterwards. The conversion through millions is
// observable in Pine arithmetic for GlobalWafers. A new filing, register
// change or ambiguous component requires fresh evidence for the issuer.
const pineProfileShares = `(
  WITH cutoff AS (SELECT NULLIF($2,'')::date AS day),
  observation AS (
    SELECT f.*, c.day, ((c.day+1)::timestamp AT TIME ZONE 'Asia/Taipei') AS until
    FROM jsonb_to_recordset($5::jsonb) AS f(symbol text, name text, market text, isin text,
      listed_on date, observed_on date, registered_shares bigint, period date, published_on date,
      ordinary_capital numeric, par_twd numeric, treasury_shares numeric)
    CROSS JOIN cutoff c
    WHERE f.symbol=i.symbol AND i.kind='stock' AND f.observed_on<=c.day
    ORDER BY f.observed_on DESC LIMIT 1
  )
  SELECT (round(f.ordinary_capital/f.par_twd, 5-floor(log(f.ordinary_capital/f.par_twd))::int)
            - f.treasury_shares)::float8 / 1000000::float8 * 1000000::float8
  FROM observation f
  WHERE i.market=f.market AND f.published_on<=f.day AND f.par_twd>0 AND f.ordinary_capital>0
    AND CASE WHEN NULLIF(to_jsonb(i)->>'isin','') IS NOT NULL THEN to_jsonb(i)->>'isin'=f.isin
             ELSE i.name=f.name AND i.listed_on=f.listed_on END
    AND (SELECT count(DISTINCT r.payload->>'type')=2 AND bool_and(r.payload @> jsonb_build_object(
           'stock_id',f.symbol,'date',f.period,'value',CASE r.payload->>'type'
             WHEN 'OrdinaryShare' THEN f.ordinary_capital ELSE f.treasury_shares END))
         FROM dataset_records r WHERE r.dataset='TaiwanStockBalanceSheet' AND r.symbol=f.symbol AND r.date=f.period
           AND r.payload->>'type' IN ('OrdinaryShare','NumberOfSharesInEntityHeldByEntityAndByItsSubsidiaries'))
    AND NOT EXISTS (
      SELECT FROM dataset_records r WHERE r.dataset='TaiwanStockBalanceSheet' AND r.symbol=f.symbol
        AND r.date>f.period AND r.date<=f.day AND (r.fetched_at<f.until OR EXISTS (
          SELECT FROM research_publications p WHERE (p.dataset,p.symbol,p.period,p.record_key,p.revision)
            =(r.dataset,r.symbol,r.date,r.record_key,r.revision)
            AND p.available_at>=p.published_at AND p.available_at<f.until AND p.source_url<>'')))
    AND (SELECT bool_and(r.payload @> jsonb_build_object('stock_id',f.symbol,'date',r.date,
             'NumberOfSharesIssued',f.registered_shares)
             AND CASE WHEN COALESCE(r.payload->>'InternationalCode','')='' THEN r.payload->>'stock_name'=f.name
                      ELSE r.payload->>'InternationalCode'=f.isin END IS TRUE)
           AND min(r.date)=f.observed_on AND max(r.date)>=COALESCE((
             SELECT max(p.date) FROM prices p WHERE p.symbol=f.symbol AND p.date<=f.day),f.observed_on)
         FROM dataset_records r WHERE r.dataset='TaiwanStockShareholding' AND r.symbol=f.symbol
           AND r.date BETWEEN f.observed_on AND f.day AND (r.date=f.observed_on OR r.fetched_at<f.until))
)`
