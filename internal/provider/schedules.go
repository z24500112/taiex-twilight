package provider

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// MOPSIncomeSchedule is the scheduled dataset of the MOPS income import
// (jobs.MOPSIncomeDataset).
const MOPSIncomeSchedule = "MOPSIncomeStatement"

// MOPSFunctionSchedule is the scheduled dataset of the financial report
// notes of expenses by function (jobs.MOPSFunctionDataset).
const MOPSFunctionSchedule = "MOPSFunctionExpense"

// MOPSConferenceSchedule is the scheduled dataset of the MOPS investor
// conference import (jobs.MOPSConferenceDataset).
const MOPSConferenceSchedule = "MOPSInvestorConference"

type ReleaseSchedule struct {
	Dataset     string `json:"dataset"`
	Name        string `json:"name"`
	Published   string `json:"published_time"`
	Check       string `json:"time"`
	Timezone    string `json:"timezone"`
	Basis       string `json:"basis"`
	Reference   string `json:"reference"`
	Frequency   string `json:"frequency"`
	Query       string `json:"query"`
	Weekdays    []int  `json:"weekdays"`
	Delay       int    `json:"delay_minutes"`
	Core        bool   `json:"core"`
	OnDemand    bool   `json:"on_demand"`
	TradingDays bool   `json:"trading_days"`
}

var releaseClock = regexp.MustCompile(`(?:^|[^0-9])([0-2][0-9]):([0-5][0-9])`)

func Schedule(d Dataset) ReleaseSchedule {
	s := ReleaseSchedule{Dataset: d.ID, Name: d.Name, Timezone: "Asia/Taipei", Check: "21:10", Basis: "本站檢查時間；來源未公布固定時刻", Reference: "https://finmind.github.io/llms-full.txt", Frequency: d.Frequency, Weekdays: []int{0, 1, 2, 3, 4, 5, 6}, Core: d.Core != "", OnDemand: d.OnDemand, Query: "逐股日期區間"}
	if d.Batch {
		s.Query = "全市場單日"
	}
	if d.Global {
		s.Query = "全市場日期區間"
	}
	if d.Frequency == "master" {
		s.Query = "完整目錄"
	}
	if match := releaseClock.FindStringSubmatch(d.UpdateSchedule); len(match) > 0 {
		h, _ := strconv.Atoi(match[1])
		m, _ := strconv.Atoi(match[2])
		s.Published = match[1] + ":" + match[2]
		s.Check = time.Date(2000, 1, 1, h, m, 0, 0, time.UTC).Add(10 * time.Minute).Format("15:04")
		s.Delay = 10
		s.Basis = "來源公布時刻後10分鐘"
		s.Weekdays = []int{1, 2, 3, 4, 5}
		s.TradingDays = true
		if strings.Contains(d.UpdateSchedule, "Mon-Sat") {
			s.Weekdays = append(s.Weekdays, 6)
			s.TradingDays = false
		}
	}
	if d.Core != "" && s.Published == "" {
		s.TradingDays = true
		s.Weekdays = []int{1, 2, 3, 4, 5}
	}
	if d.ID == "TaiwanStockTradingDailyReport" {
		s.OnDemand = false
		s.Query = "管理者自選及近7日研究標的；維護近30個交易日分點明細，逐股逐日"
	}
	return s
}
func ReleaseSchedules() []ReleaseSchedule {
	out := []ReleaseSchedule{}
	for _, d := range Catalog {
		out = append(out, Schedule(d))
	}
	// MOPS income statements of the quarters the provider's statements have
	// already brought in, read one company and quarter at a time.
	out = append(out, ReleaseSchedule{Dataset: MOPSIncomeSchedule, Name: "公開資訊觀測站綜合損益表", Check: "22:00", Timezone: "Asia/Taipei",
		Basis: "本站檢查時間；補抓 FinMind 季報已到站、尚未有觀測站損益表的股票與季別", Reference: "https://mopsov.twse.com.tw/mops/web/t164sb01",
		Frequency: "quarterly", Query: "逐股逐季", Weekdays: []int{0, 1, 2, 3, 4, 5, 6}})
	// The notes of employee benefits, depreciation and amortization by
	// function in the financial report PDFs of the same quarters, one report a
	// step, after the income statements.
	out = append(out, ReleaseSchedule{Dataset: MOPSFunctionSchedule, Name: "財報附註：員工福利、折舊及攤銷費用功能別", Check: "22:30", Timezone: "Asia/Taipei",
		Basis: "本站檢查時間；補抓 FinMind 季報已到站、尚未讀取財報 PDF 功能別附註的股票與季別", Reference: "https://doc.twse.com.tw/server-java/t57sb01",
		Frequency: "quarterly", Query: "逐股逐季", Weekdays: []int{0, 1, 2, 3, 4, 5, 6}})
	// Investor conferences, which date the quarters' earnings: every listed and
	// OTC company of the last, current and next month, two requests a month.
	out = append(out, ReleaseSchedule{Dataset: MOPSConferenceSchedule, Name: "公開資訊觀測站法人說明會", Check: "20:30", Timezone: "Asia/Taipei",
		Basis: "本站檢查時間；重新讀取上月至下月的上市、上櫃法說會一覽", Reference: "https://mopsov.twse.com.tw/mops/web/t100sb02_1",
		Frequency: "daily", Query: "逐月、上市與上櫃各一次", Weekdays: []int{0, 1, 2, 3, 4, 5, 6}})
	out = append(out, ReleaseSchedule{Dataset: "official-core", Name: "官方行情／法人／股數核對", Check: "21:10", Timezone: "Asia/Taipei", Basis: "本站核對時間（核心來源發布後）", Reference: "https://www.tpex.org.tw/", Frequency: "daily", Query: "市場整批核對", Weekdays: []int{1, 2, 3, 4, 5}, Core: true, TradingDays: true})
	return out
}
func (s ReleaseSchedule) Due(day time.Time) time.Time {
	loc, _ := time.LoadLocation("Asia/Taipei")
	parts := strings.Split(s.Check, ":")
	h, _ := strconv.Atoi(parts[0])
	m, _ := strconv.Atoi(parts[1])
	return time.Date(day.Year(), day.Month(), day.Day(), h, m, 0, 0, loc)
}
func (s ReleaseSchedule) Allowed(day time.Time, open, closed bool) bool {
	if s.TradingDays {
		return !closed && (open || (day.Weekday() != time.Saturday && day.Weekday() != time.Sunday))
	}
	for _, d := range s.Weekdays {
		if d == int(day.Weekday()) {
			return true
		}
	}
	return false
}
