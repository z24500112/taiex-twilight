package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type CalendarDay struct {
	Date        string
	Open        bool
	Description string
}

func HolidayRows(rows []map[string]any) []CalendarDay {
	out := []CalendarDay{}
	for _, r := range rows {
		date := S(r, "Date")
		if len(date) != 7 {
			continue
		}
		year, e := strconv.Atoi(date[:3])
		if e != nil {
			continue
		}
		date = fmt.Sprintf("%04d-%s-%s", year+1911, date[3:5], date[5:7])
		if _, e = time.Parse("2006-01-02", date); e != nil {
			continue
		}
		name := S(r, "Name")
		open := strings.Contains(name, "開始交易") || strings.Contains(name, "最後交易") || strings.Contains(name, "補行交易")
		out = append(out, CalendarDay{date, open, name})
	}
	return out
}
func (o *Official) Holidays(ctx context.Context) ([]CalendarDay, error) {
	req, _ := http.NewRequestWithContext(ctx, "GET", "https://openapi.twse.com.tw/v1/holidaySchedule/holidaySchedule", nil)
	res, e := o.HTTP.Do(req)
	if e != nil {
		return nil, e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("交易日曆 HTTP %d", res.StatusCode)
	}
	var rows []map[string]any
	if e = json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(&rows); e != nil {
		return nil, e
	}
	return HolidayRows(rows), nil
}
