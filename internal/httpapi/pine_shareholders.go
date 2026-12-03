package httpapi

import _ "embed"

//go:embed pine_shareholder_disclosures.json
var pineShareholderDisclosures string

// A symbol profile describes the selected analysis date, and applies to the
// whole chart. The annual report's record date and the date when that count
// was observed on the symbol profile are separate.
const pineReportedShareholders = `(
	SELECT f.shareholders
	FROM jsonb_to_recordset($4::jsonb) AS f(symbol text, isin text, market text, name text,
		listed_on date, observed_on date, register_dates date[], issued_shares bigint, shareholders bigint)
	WHERE f.symbol=i.symbol AND i.kind='stock' AND i.market=f.market AND f.observed_on<=NULLIF($2,'')::date
		AND CASE WHEN NULLIF(to_jsonb(i)->>'isin','') IS NOT NULL THEN to_jsonb(i)->>'isin'=f.isin
			ELSE i.name=f.name AND i.listed_on=f.listed_on END
		AND cardinality(f.register_dates)>0
		AND NOT EXISTS (
			SELECT FROM unnest(f.register_dates) AS d(day)
			WHERE NOT COALESCE((
				SELECT bool_and(r.payload @> jsonb_build_object('stock_id',f.symbol,'date',d.day,
					'NumberOfSharesIssued',f.issued_shares) AND
					CASE WHEN COALESCE(r.payload->>'InternationalCode','')='' THEN r.payload->>'stock_name'=f.name
						ELSE r.payload->>'InternationalCode'=f.isin END IS TRUE)
				FROM dataset_records r WHERE r.dataset='TaiwanStockShareholding' AND r.symbol=f.symbol AND r.date=d.day
			),false)
		)
	ORDER BY f.observed_on DESC LIMIT 1)`
