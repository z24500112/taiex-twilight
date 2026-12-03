package quality

import (
	"encoding/json"
	"slices"
	"testing"
	"time"
)

func TestTradingNoticeIntervals(t *testing.T) {
	const subject = "公告大同精密化學股份有限公司（股票代號：4738）減資彌補虧損換發新股"
	const body = "<p>停止股東名簿記載變更起迄日期：115年11月30日至115年12月4日。</p><p>停止股票櫃檯買賣日期：115年11月26日至115年12月4日。</p>新股票開始櫃檯買賣日期：115年12月7日。"
	ev, ok := fixedTradingStop("4738", subject, body)
	if !ok || *ev.Start != "2026-11-26" || *ev.Resume != "2026-12-07" || ev.Evidence["stop_through"] != "2026-12-04" {
		t.Fatal(ev)
	}
	const etf = "受益憑證（證券代號：0053，簡稱：元大科技市值）分割相關時程及作業。"
	ev, ok = fixedTradingStop("0053", etf, "受益憑證停止在市場買賣日期：自115年12月2日起至115年12月7日。新受益憑證上市開始買賣暨舊受益憑證終止上市日期：115年12月8日。")
	if !ok || *ev.Start != "2026-12-02" || *ev.Resume != "2026-12-08" {
		t.Fatal(ev)
	}
	for _, bad := range []struct{ symbol, subject, body string }{
		{"4750", subject, body}, {"4738", subject + "（股票代號：4750）", body}, {"4738", "取消" + subject, body}, {"4738", subject, "停止過戶日期：115年11月26日。新股票開始櫃檯買賣日期：115年12月7日。"}, {"4738", subject, "停止股票櫃檯買賣日期：115年11月26日至115年12月4日。"}, {"4738", subject, "停止股票櫃檯買賣日期：115年11月26日至115年12月9日。新股票開始櫃檯買賣日期：115年12月7日。"},
	} {
		if _, ok := fixedTradingStop(bad.symbol, bad.subject, bad.body); ok {
			t.Fatal(bad)
		}
	}
}

func TestDatedStopUsesExactMarketDateAndColumn(t *testing.T) {
	var status datedStatus
	if err := json.Unmarshal([]byte(`{"stat":"ok","date":"20261119","tables":[{"fields":["證券代號","分盤交易","停止交易"],"data":[["4804","","Ｙ"],["9999","Ｙ",""],["8084","","Y"]]}]}`), &status); err != nil {
		t.Fatal(err)
	}
	day, _ := time.Parse(time.DateOnly, "2026-11-19")
	symbols, err := status.stoppedSymbols(day)
	if err != nil || !slices.Equal(symbols, []string{"4804", "8084"}) {
		t.Fatal(symbols, err)
	}
	if _, err := status.stoppedSymbols(day.AddDate(0, 0, 1)); err == nil {
		t.Fatal("accepted a different report date")
	}
	status.Tables[0].Fields = []string{"證券代號", "分盤交易", "財務資訊重點專區"}
	if _, err := status.stoppedSymbols(day); err == nil {
		t.Fatal("accepted a missing suspension column")
	}
}

func TestMaintainedHaltNeedsFinalDateAndUnrevisedNotice(t *testing.T) {
	subject := "永冠能源科技集團有限公司（公司代號：1589）上市有價證券併案列為變更交易方法事宜。"
	body := "另該公司上市有價證券目前仍處停止買賣狀態，並維持停止買賣。本公司已公告終止上市暨停止公開發行日期為115年11月18日。"
	list := noticePage{Total: "1", tableFeed: tableFeed{Data: [][]any{{1, "115年10月12日", "公告文號", subject}}}}
	check := func(end string) bool { return confirmsMaintainedHalt(list, "1589", subject, body, "2026-10-12", end) }
	if !check("2026-11-18") || check("2026-11-19") {
		t.Fatal("mismatched delisting evidence")
	}
	list.Total = "2"
	if check("2026-11-18") {
		t.Fatal("accepted incomplete bulletin search")
	}
	list.Data = append(list.Data, []any{2, "115年11月9日", "更正公告", "公告恢復買賣"})
	if check("2026-11-18") {
		t.Fatal("ignored a later resumption")
	}
}

func TestLaterScheduleCorrectionBlocksOlderInterval(t *testing.T) {
	rows := [][]any{{1, "115/11/19", "B", "取消減資換發新股時程"}, {2, "115/11/17", "A", "減資換發新股時程"}}
	if !hasLaterScheduleChange(rows, "A", "2026-11-17") || hasLaterScheduleChange(rows, "B", "2026-11-19") {
		t.Fatal("incorrect revision ordering")
	}
}
