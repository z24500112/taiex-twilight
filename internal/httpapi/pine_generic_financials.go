package httpapi

import "strings"

// Issuers without curated filings use the provider statements directly. The
// site holds no historical publication times for these rows, so a statement
// becomes visible on the analysis date once its statutory filing deadline has
// passed, or once the site had already stored the row by that date. Annual
// reports are due by March 31 and the first three quarterly reports by May 15,
// August 14 and November 14.
const pineStatutoryVisible = `(
	  r.fetched_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Taipei') OR
	  CASE extract(month FROM r.date)::int
	    WHEN 3 THEN make_date(extract(year FROM r.date)::int,5,15)
	    WHEN 6 THEN make_date(extract(year FROM r.date)::int,8,14)
	    WHEN 9 THEN make_date(extract(year FROM r.date)::int,11,14)
	    WHEN 12 THEN make_date(extract(year FROM r.date)::int+1,3,31)
	  END <= $2::date)`

// The site holds no earnings release times. A quarter's earnings event falls
// on its statutory filing deadline, or on the day the site stored the report
// when that came first.
const pineGenericEarningsRows = `
	SELECT (x.day + time '09:00') AT TIME ZONE 'Asia/Taipei',x.value,x.day FROM (
	  SELECT DISTINCT ON (r.date) r.date,(r.payload->>'value')::double precision AS value,
	    LEAST((r.fetched_at AT TIME ZONE 'Asia/Taipei')::date, CASE extract(month FROM r.date)::int
	      WHEN 3 THEN make_date(extract(year FROM r.date)::int,5,15)
	      WHEN 6 THEN make_date(extract(year FROM r.date)::int,8,14)
	      WHEN 9 THEN make_date(extract(year FROM r.date)::int,11,14)
	      WHEN 12 THEN make_date(extract(year FROM r.date)::int+1,3,31)
	    END) AS day
	  FROM dataset_records r
	  WHERE r.symbol=$1 AND r.dataset='TaiwanStockFinancialStatements' AND r.payload->>'type'='EPS'
	    AND jsonb_typeof(r.payload->'value')='number' AND extract(month FROM r.date) IN (3,6,9,12)
	    AND r.date=(date_trunc('month',r.date)+interval '1 month - 1 day')::date
	  ORDER BY r.date,r.revision DESC,r.record_key
	) x WHERE x.day<=$2::date`

const pineNoEarningsRows = `SELECT NULL::timestamptz,NULL::double precision,NULL::date WHERE $2::date IS NULL`

// replaceOnce panics when the curated query no longer contains the text that
// the generic variant rewrites, so a change to one cannot silently skip the other.
func replaceOnce(query, old, replacement string) string {
	if strings.Count(query, old) != 1 {
		panic("Revalidate the generic financial query: " + old)
	}
	return strings.Replace(query, old, replacement, 1)
}

// The provider reports single-quarter income statements, including the fourth
// quarter, and the existing period inference recognises them from the first
// and third quarters. Fiscal years end in December.
var pineGenericVerifyFilings = replaceOnce(replaceOnce(pineVerifyFilings,
	`(p.revision IS NOT NULL OR f.symbol IS NOT NULL)`,
	`(p.revision IS NOT NULL OR f.symbol IS NOT NULL OR `+pineStatutoryVisible+`)`),
	`CASE WHEN f.symbol IS NULL THEN '{}' ELSE`,
	`CASE WHEN f.symbol IS NULL AND p.revision IS NULL THEN '{"fiscal_year_end_month":12}' WHEN f.symbol IS NULL THEN '{}' ELSE`)

var pineGenericFinancialRows = pineFilingSources + `$7::jsonb` + pineGenericVerifyFilings + pineStatementPeriods

// Cash-flow statements report year-to-date totals, so a generic row covers the
// months from January to its period end.
var pineGenericCashFlowPeriods = replaceOnce(replaceOnce(replaceOnce(pineCashFlowPeriods,
	`AND (p.revision IS NOT NULL OR f.symbol IS NOT NULL)`,
	`AND (p.revision IS NOT NULL OR f.symbol IS NOT NULL OR `+pineStatutoryVisible+`)`),
	`THEN (p.evidence->>'period_months')::int END) AS months`,
	`THEN (p.evidence->>'period_months')::int END,
	    CASE WHEN p.revision IS NULL AND f.symbol IS NULL THEN extract(month FROM r.date)::int END) AS months`),
	`THEN (p.evidence->>'fiscal_year_end_month')::int END) AS year_end`,
	`THEN (p.evidence->>'fiscal_year_end_month')::int END,
	    CASE WHEN p.revision IS NULL AND f.symbol IS NULL THEN 12 END) AS year_end`)
