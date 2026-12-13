package httpapi

import (
	"context"
	"strings"
	"testing"
	"twstock/internal/research"
)

// The backtest's preflight lists its stocks' trading suspensions once each,
// and says what the backtest does on those days under its engine version.
func TestBacktestPreflightListsSuspensions(t *testing.T) {
	f := recoverySetup(t)
	f.sql(t, `INSERT INTO instruments(symbol,name,market,kind,listed_on) VALUES('6173','停牌驗收','tpex','stock','2002-04-19'),('6174','正常驗收','tpex','stock','2002-04-19');
		INSERT INTO calendar(market,date,is_open,source) SELECT 'all',d,extract(isodow from d)<6,'test' FROM generate_series('2026-09-01'::date,'2026-10-30','1 day')d;
		INSERT INTO prices(symbol,date,open,high,low,close,volume,amount,market,source,revision)
		SELECT i.symbol,c.date,100,101,99,100,1000,100000,'tpex','test',1 FROM instruments i CROSS JOIN calendar c
		WHERE c.is_open AND i.symbol IN ('6173','6174') AND NOT (i.symbol='6173' AND c.date BETWEEN '2026-10-07' AND '2026-10-16');
		INSERT INTO instrument_events(symbol,kind,start_date,resume_date,observed_on,source,source_key,reason) VALUES
		('6173','suspension','2026-10-07','2026-10-19','2026-10-06','tpex-reduction','reduction','減資換發股票停止買賣'),
		('6173','suspension','2026-10-07','2026-10-19','2026-10-06','verified-audit','audit','減資換發股票停止買賣'),
		('6174','suspension','2026-06-01','2026-06-03','2026-05-30','test','old','long before the range')`)
	d := research.DefaultDefinition()
	d.Markets = []string{"tpex"}
	d.Symbols = []string{"6173", "6174"}
	for _, c := range []struct {
		version, rule string
	}{{research.EngineVersion, "不進場"}, {research.P2HornEngineVersion, "回測會停止"}} {
		pf, err := research.InspectVersion(context.Background(), f.app.S, d, "2026-10-01", "2026-10-30", c.version)
		if err != nil {
			t.Fatal(err)
		}
		if len(pf.Suspensions) != 1 || pf.Suspensions[0]["symbol"] != "6173" || pf.Suspensions[0]["resume"] != "2026-10-19" {
			t.Fatal(c.version, pf.Suspensions)
		}
		warning := pf.Warnings[len(pf.Warnings)-1]
		if !strings.Contains(warning, "6173 停牌驗收 2026-10-07 起停止買賣、2026-10-19 復牌（減資換發股票停止買賣）") || !strings.Contains(warning, c.rule) {
			t.Fatal(c.version, warning)
		}
	}
}
