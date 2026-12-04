package provider

import (
	"context"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"twstock/internal/store"
)

// MOPSConference is one investor conference on MOPS's listing (t100sb02_1):
// the company, its date (YYYY-MM-DD) and time (HH:MM, Taipei), place and the
// company's summary of it.
type MOPSConference struct {
	Symbol, Name, Date, Time, Place, Summary string
}

// MOPSConferenceURL lists one month's investor conferences of a market
// ("sii" listed, "otc" OTC), every company at once.
const MOPSConferenceURL = "https://mopsov.twse.com.tw/mops/web/ajax_t100sb02_1"

var (
	mopsConferenceRow  = regexp.MustCompile(`(?is)<tr class='(?:even|odd)' data-type='body'\s*>(.*?)</tr>`)
	mopsConferenceDate = regexp.MustCompile(`^(\d{2,3})/(\d{2})/(\d{2})$`)
	mopsConferenceTime = regexp.MustCompile(`^\d{1,2}:\d{2}$`)
)

// ParseMOPSConferences reads the conferences of a t100sb02_1 page. A row
// whose date or time is not readable is left out.
func ParseMOPSConferences(page []byte) []MOPSConference {
	var conferences []MOPSConference
	for _, row := range mopsConferenceRow.FindAllStringSubmatch(string(page), -1) {
		var cells []string
		for _, cell := range mopsCell.FindAllStringSubmatch(row[1], -1) {
			cells = append(cells, strings.TrimSpace(html.UnescapeString(mopsTag.ReplaceAllString(cell[1], ""))))
		}
		if len(cells) < 6 {
			continue
		}
		date := mopsConferenceDate.FindStringSubmatch(cells[2])
		if date == nil || !mopsConferenceTime.MatchString(cells[3]) {
			continue
		}
		year, _ := strconv.Atoi(date[1])
		clock := cells[3]
		if len(clock) == 4 {
			clock = "0" + clock
		}
		conferences = append(conferences, MOPSConference{Symbol: cells[0], Name: cells[1],
			Date: fmt.Sprintf("%04d-%s-%s", year+1911, date[2], date[3]), Time: clock, Place: cells[4], Summary: cells[5]})
	}
	return conferences
}

// MOPSConferencePage reads one month's listing of a market.
func (o *Official) MOPSConferencePage(ctx context.Context, market string, year int, month time.Month) ([]byte, error) {
	form := url.Values{"encodeURIComponent": {"1"}, "step": {"1"}, "firstin": {"1"}, "off": {"1"}, "TYPEK": {market},
		"year": {strconv.Itoa(year - 1911)}, "month": {fmt.Sprintf("%02d", int(month))}}
	address := MOPSConferenceURL + "?" + form.Encode()
	cooldown := time.Duration(0)
	if o.Store != nil {
		release, e := o.Store.SourceRequest(ctx, address)
		if e != nil {
			return nil, e
		}
		defer func() { release(cooldown) }()
	}
	req, _ := http.NewRequestWithContext(ctx, "POST", MOPSConferenceURL, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "TWStock-Local/1.0")
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, fmt.Errorf("公開資訊觀測站連線失敗")
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		cooldown = store.SourceRetryAfter(res.Header.Get("Retry-After"))
		return nil, &store.SourceCooldownError{RetryAfter: cooldown}
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("公開資訊觀測站 HTTP %d", res.StatusCode)
	}
	return io.ReadAll(io.LimitReader(res.Body, 16<<20))
}
