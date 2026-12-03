package quality

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"twstock/internal/store"
)

const noticeDay = `(?:民國)?[0-9]{3,4}年[0-9]{1,2}月[0-9]{1,2}日`

var (
	noticeCode          = regexp.MustCompile(`(?:股票|證券|公司|基金)代[號碼][：:]([0-9]{4,6}[A-Z]?)(?:[^A-Z0-9]|$)`)
	noticeMarkup        = regexp.MustCompile(`<[^>]+>`)
	tradingStop         = regexp.MustCompile(`(?:停止股票(?:櫃檯|興櫃|上櫃)買賣|(?:舊股票|受益憑證)停止在市場買賣)(?:日期|期間)[：:]自?(` + noticeDay + `)(?:起)?(?:至(` + noticeDay + `))?`)
	tradingResume       = regexp.MustCompile(`(?:新股票開始(?:櫃檯|興櫃|上櫃)買賣|新(?:股票|受益憑證)上市開始買賣(?:暨舊(?:股票|受益憑證)終止上市)?)(?:日期|日)[：:]自?(` + noticeDay + `)`)
	maintainedDelisting = regexp.MustCompile(`已公告終止上市暨停止公開發行日期為(` + noticeDay + `)`)
	revisedNotice       = regexp.MustCompile(`恢復|取消|撤銷|撤回|免除|暫緩|展延|延期|更正`)
	noticeTopic         = regexp.MustCompile(`換發|減資|分割|面額|停止.*買賣|暫停交易`)
)

// Only a dated stop/resumption for the same security establishes a continuous interval.
// Book closure dates, intraday interruptions and the absence of a quote do not.
func noticeText(s string) string {
	return strings.Join(strings.Fields(html.UnescapeString(noticeMarkup.ReplaceAllString(s, " "))), "")
}
func fixedTradingStop(symbol, subject, body string) (Event, bool) {
	subject = noticeText(subject)
	if !noticeTopic.MatchString(subject) || strings.Contains(subject, "撤銷") || strings.Contains(subject, "取消") {
		return Event{}, false
	}
	codes := noticeCode.FindAllStringSubmatch(subject, -1)
	if len(codes) != 1 || codes[0][1] != symbol {
		return Event{}, false
	}
	text := noticeText(body)
	stops, resumes := tradingStop.FindAllStringSubmatch(text, -1), tradingResume.FindAllStringSubmatch(text, -1)
	if len(stops) != 1 || len(resumes) != 1 {
		return Event{}, false
	}
	start, resume := parseDate(stops[0][1]), parseDate(resumes[0][1])
	if start == nil || resume == nil || *start >= *resume {
		return Event{}, false
	}
	evidence := map[string]any{"subject": subject, "trading_stop": stops[0][0], "trading_resume": resumes[0][0]}
	if stops[0][2] != "" {
		end := parseDate(stops[0][2])
		if end == nil || *end < *start || *end >= *resume {
			return Event{}, false
		}
		evidence["stop_through"] = *end
	}
	reason := "官方公告停止買賣"
	if strings.Contains(subject, "減資") {
		reason = "減資換發股票停止買賣"
	} else if strings.Contains(subject, "分割") {
		reason = "受益憑證分割停止買賣"
	}
	return Event{Symbol: symbol, Kind: "suspension", Start: start, Resume: resume, Reason: reason, Evidence: evidence}, true
}

type noticePage struct {
	tableFeed
	Stat  string      `json:"stat"`
	Total json.Number `json:"total"`
}
type noticeDetail struct {
	Stat string
	Data struct{ Subject, Content, Number string }
}

// Look up a symbol once for all its missing sessions in the month. Reuse the
// exchange request budget shared with the regular data importers.
func CheckTradingNotices(ctx context.Context, s *store.Store, market, symbol string, month, now time.Time, days []time.Time) error {
	var dailyErr error
	if market == "tpex" && len(days) > 0 {
		allStopped := true
		for _, day := range days {
			stopped, err := checkTPExStop(ctx, s, symbol, day)
			if err != nil {
				dailyErr = err
				allStopped = false
				break
			}
			if !stopped {
				allStopped = false
			}
		}
		if allStopped {
			return nil
		}
	}
	return errors.Join(dailyErr, checkNoticeIntervals(ctx, s, market, symbol, month, now, days))
}

type datedStatus struct {
	tableFeed
	Date, Stat string
}

func (f datedStatus) stoppedSymbols(day time.Time) ([]string, error) {
	if f.Date != day.Format("20060102") || !strings.EqualFold(f.Stat, "ok") || len(f.Tables) != 1 {
		return nil, fmt.Errorf("櫃買停止交易名單日期或格式不符")
	}
	t := f.Tables[0]
	code, flag := slices.Index(t.Fields, "證券代號"), slices.Index(t.Fields, "停止交易")
	if code < 0 || flag < 0 || t.Data == nil {
		return nil, fmt.Errorf("櫃買停止交易名單欄位不符")
	}
	var symbols []string
	for _, r := range t.Data {
		if y := cell(r, flag); y == "Y" || y == "Ｙ" {
			symbols = append(symbols, cell(r, code))
		}
	}
	return symbols, nil
}

func checkTPExStop(ctx context.Context, s *store.Store, symbol string, day time.Time) (bool, error) {
	var known bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM instrument_events WHERE symbol=$1 AND kind='suspension' AND source IN ('tpex-dated-status','tpex-stopped') AND observed_on=$2)`, symbol, day).Scan(&known); err != nil || known {
		return known, err
	}
	address := "https://www.tpex.org.tw/www/zh-tw/afterTrading/chtm?response=json&date=" + url.QueryEscape(day.Format("2006/01/02"))
	var report datedStatus
	if err := fetchJSON(ctx, s, address, &report); err != nil {
		return false, err
	}
	symbols, err := report.stoppedSymbols(day)
	if err != nil {
		return false, err
	}
	date := day.Format(time.DateOnly)
	for _, code := range symbols {
		ev := Event{Symbol: code, Kind: "suspension", Observed: date, Source: "tpex-dated-status", Key: code + ":" + date, URL: address, Reason: "櫃買中心當日停止交易名單", Evidence: map[string]any{"report_date": date, "symbol": code, "停止交易": "Y"}}
		if err := SaveEvent(ctx, s, ev); err != nil {
			return false, err
		}
	}
	return slices.Contains(symbols, symbol), nil
}

func checkNoticeIntervals(ctx context.Context, s *store.Store, market, symbol string, month, now time.Time, days []time.Time) error {
	twse := market == "twse"
	if !twse && market != "tpex" && market != "emerging" {
		return fmt.Errorf("無適用的交易市場公告來源")
	}
	from := month.AddDate(0, -3, 0)
	to := month.AddDate(0, 2, -1)
	if to.After(now) {
		to = now
	}
	var api, address string
	if twse {
		api = "https://wwwc.twse.com.tw/rwd/zh/announcement/"
		address = api + "announcement?" + url.Values{"startDate": {from.Format("20060102")}, "endDate": {to.Format("20060102")}, "keyword": {symbol}, "response": {"json"}}.Encode()
	} else {
		api = "https://www.tpex.org.tw/www/zh-tw/bulletin/"
		address = api + "announcement?" + url.Values{"startDate": {from.Format("2006/01/02")}, "endDate": {to.Format("2006/01/02")}, "cate": {"all"}, "txtKeyword": {symbol}, "response": {"json"}}.Encode()
	}
	var list noticePage
	if err := fetchJSON(ctx, s, address, &list); err != nil {
		return err
	}
	if strings.Contains(list.Stat, "沒有符合條件的資料") {
		return nil
	}
	if !strings.EqualFold(list.Stat, "ok") || (list.Data == nil && len(list.Tables) == 0) {
		return fmt.Errorf("公告清單格式或狀態不符")
	}
	// Confirm the termination against the actual exchange listing history. A
	// projected or subsequently withdrawn delisting cannot close earlier gaps.
	var delisted string
	if twse {
		if err := s.DB.QueryRow(ctx, `SELECT coalesce((SELECT i.delisted_on::text FROM instruments i WHERE symbol=$1 AND i.delisted_on BETWEEN $2 AND $3
 AND EXISTS(SELECT 1 FROM instrument_events e WHERE e.symbol=i.symbol AND e.kind='delisting' AND e.source='official-listings' AND e.start_date=i.delisted_on AND e.observed_on>=i.delisted_on)), '')`, symbol, month, to).Scan(&delisted); err != nil {
			return err
		}
	}
	for _, row := range list.rows() {
		title, ref, key := cell(row, 3), cell(row, 4), cell(row, 2)
		if !noticeTopic.MatchString(title) && !(delisted != "" && strings.Contains(title, "變更交易方法")) {
			continue
		}
		if ref == "" || key == "" {
			return fmt.Errorf("公告缺少識別碼")
		}
		var subject, body, link string
		if twse {
			link = api + "announcement_detail?id=" + url.QueryEscape(ref) + "&response=json"
			var detail noticePage
			if err := fetchJSON(ctx, s, link, &detail); err != nil {
				return err
			}
			if !strings.EqualFold(detail.Stat, "ok") || len(detail.Data) != 1 || cell(detail.Data[0], 2) != key {
				return fmt.Errorf("證交所公告文號或內容不符")
			}
			subject, body = cell(detail.Data[0], 3), cell(detail.Data[0], 5)
		} else {
			u, err := url.Parse(ref)
			if err != nil || u.RawQuery == "" {
				return fmt.Errorf("櫃買公告連結格式不符")
			}
			link = api + "annDetail?" + u.RawQuery
			var detail noticeDetail
			if err := fetchJSON(ctx, s, link, &detail); err != nil {
				return err
			}
			if !strings.EqualFold(detail.Stat, "ok") || detail.Data.Number != key {
				return fmt.Errorf("櫃買公告文號或內容不符")
			}
			subject, body = detail.Data.Subject, detail.Data.Content
		}
		if subject == "" || body == "" {
			return fmt.Errorf("公告未提供完整內文")
		}
		issued := parseDate(cell(row, 1))
		if delisted != "" && issued != nil && confirmsMaintainedHalt(list, symbol, subject, body, *issued, delisted) {
			if err := savePreDelistingDays(ctx, s, symbol, *issued, delisted, key, link, days); err != nil {
				return err
			}
		}
		ev, ok := fixedTradingStop(symbol, subject, body)
		if !ok {
			continue
		}
		if issued == nil || hasLaterScheduleChange(list.rows(), key, *issued) {
			return fmt.Errorf("公告日期或後續修訂需要複核")
		}
		ev.Source = "exchange-trading-notice"
		ev.Key = key
		ev.URL = link
		ev.Observed = now.Format(time.DateOnly)
		if err := SaveEvent(ctx, s, ev); err != nil {
			return err
		}
	}
	return nil
}

// A confirmed delisting alone says nothing about trading before that day.
// Require a notice explicitly maintaining the halt, the same final date, and a
// complete bulletin search with no intervening resumption or revised decision.
func confirmsMaintainedHalt(list noticePage, symbol, subject, body, issued, delisted string) bool {
	text := noticeText(body)
	codes := noticeCode.FindAllStringSubmatch(noticeText(subject), -1)
	end := maintainedDelisting.FindAllStringSubmatch(text, -1)
	if len(codes) != 1 || codes[0][1] != symbol || !strings.Contains(text, "仍處停止買賣狀態，並維持停止買賣") || len(end) != 1 || issued >= delisted {
		return false
	}
	date := parseDate(end[0][1])
	total, err := list.Total.Int64()
	if date == nil || *date != delisted || err != nil || total != int64(len(list.Data)) || total == 0 {
		return false
	}
	for _, r := range list.Data {
		published := parseDate(cell(r, 1))
		if published == nil || (*published >= issued && revisedNotice.MatchString(cell(r, 3))) {
			return false
		}
	}
	return true
}

func savePreDelistingDays(ctx context.Context, s *store.Store, symbol, issued, delisted, key, link string, days []time.Time) error {
	var conflict bool
	err := s.DB.QueryRow(ctx, `SELECT
 EXISTS(SELECT 1 FROM prices WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND (volume>0 OR amount>0))
 OR EXISTS(SELECT 1 FROM broker_daily WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND (top_buy>0 OR top_sell>0))
 OR EXISTS(SELECT 1 FROM broker_branch_days WHERE symbol=$1 AND date BETWEEN $2 AND $3 AND row_count>0)
 OR EXISTS(SELECT 1 FROM instrument_events WHERE symbol=$1 AND kind='suspension' AND resume_date BETWEEN $2 AND $3)`, symbol, issued, delisted).Scan(&conflict)
	if err != nil || conflict {
		return err
	}
	for _, day := range days {
		date := day.Format(time.DateOnly)
		if date < issued || date >= delisted {
			continue
		}
		ev := Event{Symbol: symbol, Kind: "suspension", Observed: date, Source: "twse-delisting-halt", Key: key + ":" + date, URL: link,
			Reason: "證交所公告維持停止買賣，已於" + delisted + "終止上市", Evidence: map[string]any{"notice_date": issued, "notice_number": key, "delisted_on": delisted, "listing_source": "official-listings", "target_date": date}}
		if err := SaveEvent(ctx, s, ev); err != nil {
			return err
		}
	}
	return nil
}

func hasLaterScheduleChange(rows [][]any, key, issued string) bool {
	for _, row := range rows {
		if cell(row, 2) == key {
			continue
		}
		title := cell(row, 3)
		if !noticeTopic.MatchString(title) || !revisedNotice.MatchString(title) {
			continue
		}
		day := parseDate(cell(row, 1))
		if day == nil || *day >= issued {
			return true
		}
	}
	return false
}
