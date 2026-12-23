package httpapi

import (
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/json"
)

//go:embed pine_twse_block_history.json
var pineTWSEBlockSource []byte

var pineTWSEBlockHistory = func() map[string]json.RawMessage {
	var symbols map[string]json.RawMessage
	if err := json.Unmarshal(pineTWSEBlockSource, &symbols); err != nil {
		panic(err)
	}
	return symbols
}()

//go:embed pine_exchange_block_days.json.gz
var pineExchangeBlockSource []byte

var pineExchangeBlockHistory = func() map[string]json.RawMessage {
	r, err := gzip.NewReader(bytes.NewReader(pineExchangeBlockSource))
	if err != nil {
		panic(err)
	}
	defer r.Close()
	var symbols map[string]json.RawMessage
	if err := json.NewDecoder(r).Decode(&symbols); err != nil {
		panic(err)
	}
	return symbols
}()

func pineBlockRows(history map[string]json.RawMessage, symbol string) string {
	if rows := history[symbol]; len(rows) != 0 {
		return string(rows)
	}
	return "[]"
}

// TWSE and TPEx daily totals include odd lots, fixed-price after-hours and
// block trades. TWSE publishes single-security trades and basket components.
// TPEx prints are reconciled against its dated category totals. Use these
// reports only for the same venue, date and inclusive daily share count.
//
// The block trades of a day arrive about four hours after its prices. Until
// then the newest day has the exchange's inclusive total, which is exact for
// all but the thirty or so stocks a day with a block trade, and is marked
// provisional: without a volume every script would take the day it is asked
// about for one without trading. A day still missing its report after a week
// is unverified, like any older one.
const pineVolumeCTEs = `, block_coverage AS (
    SELECT range_agg(daterange(start_date,end_date,'[]')) AS dates FROM coverage
    WHERE dataset='TaiwanStockBlockTrade' AND source='finmind' AND symbol IN ('',$1)
    AND status IN ('fetched','verified')
), block_volumes AS (
    SELECT date, bool_and(COALESCE(payload->>'volume','') ~ '^[0-9]+$') AS valid,
           sum(CASE WHEN payload->>'volume' ~ '^[0-9]+$' THEN (payload->>'volume')::numeric END) AS shares
    FROM dataset_records WHERE symbol=$1 AND dataset='TaiwanStockBlockTrade' GROUP BY date
), finmind_totals AS (
    SELECT date,min((payload->>'Trading_Volume')::numeric) AS shares FROM dataset_records
    WHERE symbol=$1 AND dataset='TaiwanStockPrice' AND payload->>'Trading_Volume' ~ '^[0-9]+$'
    GROUP BY date HAVING min((payload->>'Trading_Volume')::numeric)=max((payload->>'Trading_Volume')::numeric)
), official_blocks AS (
    SELECT date,coalesce(market,'twse') AS market,min(total) AS total,min(single+basket) AS shares
    FROM jsonb_to_recordset($4::jsonb || $5::jsonb) AS r(date date,market text,total bigint,single bigint,basket bigint)
    GROUP BY date,coalesce(market,'twse')
    HAVING min(total)=max(total) AND min(single+basket)=max(single+basket)
)`

const pineVolumeJoins = ` CROSS JOIN block_coverage bc LEFT JOIN block_volumes bv ON bv.date=p.date
    LEFT JOIN finmind_totals ft ON ft.date=p.date
    LEFT JOIN official_blocks ob ON p.market=ob.market AND ob.date=p.date AND ob.total=p.volume
    CROSS JOIN LATERAL (SELECT CASE
        WHEN p.market NOT IN ('twse','tpex') THEN p.volume
        WHEN NOT COALESCE(bc.dates @> p.date,false) AND ob.shares BETWEEN 0 AND p.volume
             AND p.source IN ('finmind',p.market||'_official') THEN p.volume-ob.shares
        WHEN p.date>=upper(bc.dates) AND p.date>(now() AT TIME ZONE 'Asia/Taipei')::date-7 AND bv.date IS NULL
             AND p.source IN ('finmind',p.market||'_official') THEN p.volume
        WHEN NOT COALESCE(bc.dates @> p.date,false) OR bv.valid=false THEN NULL
        WHEN (p.source='finmind' OR p.source=(p.market||'_official') AND ft.shares=p.volume) AND p.volume>=COALESCE(bv.shares,0) THEN p.volume-COALESCE(bv.shares,0)
        WHEN p.source=(p.market||'_official') AND (COALESCE(bv.shares,0)=0 OR ft.shares=p.volume+bv.shares) THEN p.volume
    END AS shares) nv`

const pineVolumeFields = `nv.shares AS non_block_volume,
    CASE WHEN p.market NOT IN ('twse','tpex') THEN 'source' WHEN nv.shares IS NULL THEN 'unverified'
    WHEN NOT COALESCE(bc.dates @> p.date,false) AND ob.shares IS NULL THEN 'provisional' ELSE p.market||'_non_block' END AS volume_basis,`
