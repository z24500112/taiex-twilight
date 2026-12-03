package marketdata

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"sort"
	"time"
	"twstock/internal/store"
)

type Repository struct{ S *store.Store }

func (r Repository) Calendar(ctx context.Context) (Calendar, error) {
	rows, e := r.S.DB.Query(ctx, `SELECT date::text,is_open FROM market_calendar UNION ALL SELECT date::text||':night_closed',true FROM market_calendar WHERE NOT night_open UNION ALL SELECT 'expiry:'||month||':'||expires_on::text,true FROM market_contracts WHERE expires_on IS NOT NULL UNION ALL SELECT DISTINCT trading_date::text,true FROM market_bars WHERE product='TX' AND resolution='day' AND session='day'`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	c := Calendar{}
	for rows.Next() {
		var d string
		var yes bool
		if e = rows.Scan(&d, &yes); e != nil {
			return nil, e
		}
		c[d] = yes
	}
	return c, rows.Err()
}
func (r Repository) Expiries(ctx context.Context, c Calendar) (map[string]string, error) {
	rows, e := r.S.DB.Query(ctx, `SELECT month,COALESCE(expires_on::text,'') FROM market_contracts WHERE product='TX' ORDER BY month`)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var m, d string
		if e = rows.Scan(&m, &d); e != nil {
			return nil, e
		}
		if d == "" {
			v := c.ContractExpiry(m)
			if !v.IsZero() {
				d = v.Format("2006-01-02")
			}
		}
		if d != "" {
			out[m] = d
		}
	}
	return out, rows.Err()
}
func SaveBar(ctx context.Context, tx pgx.Tx, b Bar, res string) error {
	p, e := json.Marshal(b)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO market_bars(product,contract,resolution,session,trading_date,start_time,source_kind,payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(product,contract,resolution,start_time,source_kind) DO UPDATE SET payload=excluded.payload,session=excluded.session,trading_date=excluded.trading_date,revision=nextval('market_revision_seq'),updated_at=now() WHERE market_bars.payload<>excluded.payload`, b.Product, b.Contract, res, b.Session, b.Date, b.Start, b.Source, p)
	return e
}
func SaveContract(ctx context.Context, tx pgx.Tx, month, code, expiry, source string) error {
	if !monthPattern.MatchString(month) {
		return nil
	}
	_, e := tx.Exec(ctx, `INSERT INTO market_contracts(product,month,snapshot_id,expires_on,expiry_source) VALUES('TX',$1,NULLIF($2,''),NULLIF($3,'')::date,$4) ON CONFLICT(product,month) DO UPDATE SET snapshot_id=COALESCE(excluded.snapshot_id,market_contracts.snapshot_id),expires_on=COALESCE(excluded.expires_on,market_contracts.expires_on),expiry_source=CASE WHEN excluded.expires_on IS NULL THEN market_contracts.expiry_source ELSE excluded.expiry_source END,updated_at=now()`, month, code, expiry, source)
	if e != nil {
		return e
	}
	_, e = tx.Exec(ctx, `INSERT INTO instruments(symbol,name,market,kind) VALUES($1,$2,'taifex','future') ON CONFLICT DO NOTHING`, "FUT:TX:"+month, "臺指期 "+month[:4]+"/"+month[4:])
	return e
}

type History struct {
	Items              []Bar            `json:"items"`
	Product            string           `json:"product"`
	PriceUnit          string           `json:"price_unit"`
	QuantityUnit       *string          `json:"quantity_unit"`
	MarketQuantityUnit string           `json:"market_quantity_unit,omitempty"`
	MarketAmountUnit   string           `json:"market_amount_unit,omitempty"`
	Version            string           `json:"version"`
	Start              string           `json:"first_date"`
	End                string           `json:"latest_date"`
	Gaps               []map[string]any `json:"gaps"`
	Recovery           []map[string]any `json:"recovery"`
}

func (r Repository) History(ctx context.Context, id, res, date, session string, admin ...bool) (History, error) {
	product, contract, ok := ParseID(id)
	out := History{Items: []Bar{}, Product: product, PriceUnit: "點", Version: Version, Gaps: []map[string]any{}}
	if !ok {
		return out, fmt.Errorf("找不到指數或期貨標的")
	}
	if product == "TX" {
		u := "口"
		out.QuantityUnit = &u
	} else {
		out.MarketQuantityUnit = "股"
		out.MarketAmountUnit = "元"
	}
	c, e := r.Calendar(ctx)
	if e != nil {
		return out, e
	}
	exp, e := r.Expiries(ctx, c)
	if e != nil {
		return out, e
	}
	daily := res == "day"
	dbres := "1"
	if daily {
		dbres = "day"
	}
	end := date
	if end == "" {
		e = r.S.DB.QueryRow(ctx, `SELECT COALESCE(max(trading_date)::text,'') FROM market_bars WHERE product=$1 AND resolution=$2 AND ($3 IN ('','NEAR') OR contract=$3)`, product, dbres, contract).Scan(&end)
		if e != nil {
			return out, e
		}
	}
	if end == "" {
		return out, nil
	}
	start := "1900-01-01"
	if !daily {
		start = Day(end).AddDate(0, 0, -45).Format("2006-01-02")
	}
	if res == "line" {
		start = end
	}
	rows, e := r.S.DB.Query(ctx, `SELECT payload,revision FROM (SELECT DISTINCT ON(contract,start_time) payload,revision,start_time FROM market_bars WHERE product=$1 AND resolution=$2 AND trading_date BETWEEN $3::date AND $4::date AND ($5 IN ('','NEAR') OR contract=$5) AND ($6='all' OR session=$6) ORDER BY contract,start_time,(source_kind='official') DESC) b ORDER BY start_time`, product, dbres, start, end, contract, session)
	if e != nil {
		return out, e
	}
	defer rows.Close()
	items := []Bar{}
	for rows.Next() {
		var p []byte
		var rev int64
		if e = rows.Scan(&p, &rev); e != nil {
			return out, e
		}
		var b Bar
		if e = json.Unmarshal(p, &b); e != nil {
			return out, e
		}
		b.Revision = rev
		if contract == "NEAR" && b.Contract != Near(b.Date, exp) {
			continue
		}
		if !Valid(b) {
			continue
		}
		items = append(items, b)
	}
	if e = rows.Err(); e != nil {
		return out, e
	}
	rows.Close()
	if product != "TX" {
		if !daily {
			if e = r.attachActivity(ctx, items, product, start, end); e != nil {
				return out, e
			}
		} else {
			for i := range items {
				items[i].MarketVolumeSource = "official"
				items[i].MarketAmountSource = "official"
				items[i].ActivityMissing = activityMissing(Activity{Volume: items[i].MarketVolume, Amount: items[i].Amount})
			}
		}
	}
	if daily && session == "all" {
		items = DailyCombined(items, c)
	} else if !daily {
		n := 1
		if res != "line" {
			fmt.Sscan(res, &n)
		}
		items = Aggregate(items, n, c, time.Now())
	}
	previous := ""
	for i := range items {
		if product == "TX" && contract == "NEAR" && previous != "" && previous != items[i].Contract {
			items[i].Rollover = true
			items[i].Change = nil
		}
		previous = items[i].Contract
		if items[i].Missing == nil {
			items[i].Missing = []string{}
		}
	}
	out.Items = items
	if len(items) > 0 {
		out.Start = items[0].Date
		out.End = items[len(items)-1].Date
	}
	gaps, e := r.S.JSON(ctx, `SELECT jsonb_build_object('date',query_date,'state',state,'reason',message,'checked_at',checked_at) FROM market_completeness WHERE product=$1 AND query_date BETWEEN $2::date AND $3::date AND state NOT IN ('complete','closed') AND (($4 AND dataset IN ('index_daily','future_daily')) OR (NOT $4 AND dataset IN ('taiex_minute','tpex_minute','future_minute','taiex_activity'))) ORDER BY query_date DESC`, product, start, end, daily)
	if e != nil {
		return out, e
	}
	out.Gaps = gaps
	if !daily {
		out.Recovery, e = r.S.Recoveries(ctx, "market", product, contract, start, end, len(admin) > 0 && admin[0])
		if e != nil {
			return out, e
		}
		filtered := []map[string]any{}
		for _, gap := range out.Recovery {
			if session != "all" && gap["session"] != session {
				continue
			}
			if contract == "NEAR" && gap["contract"] != Near(fmt.Sprint(gap["trading_date"]), exp) {
				continue
			}
			filtered = append(filtered, gap)
		}
		out.Recovery = filtered
	}
	return out, nil
}
func (r Repository) Coverage(ctx context.Context) ([]map[string]any, error) {
	return r.S.JSON(ctx, `SELECT jsonb_build_object('product',product,'resolution',resolution,'source',source_kind,'first_date',min(trading_date),'last_date',max(trading_date),'dates',count(DISTINCT trading_date),'bars',count(*),'contracts',count(DISTINCT contract)) FROM market_bars GROUP BY product,resolution,source_kind ORDER BY product,resolution`)
}
func sortedBars(m map[string]Bar) []Bar {
	out := make([]Bar, 0, len(m))
	for _, b := range m {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Start.Equal(out[j].Start) {
			return out[i].Contract < out[j].Contract
		}
		return out[i].Start.Before(out[j].Start)
	})
	return out
}
