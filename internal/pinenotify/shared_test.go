package pinenotify

import "testing"

func TestAnswerSum(t *testing.T) {
	page := func(items, recovery, now string) []byte {
		return []byte(`{"date":"2026-12-24","interval":1,"items":[` + items + `],"recovery":[` + recovery + `],"sample_note":"樣本","server_time":"` + now + `","source":"official"}`)
	}
	const path = "/realtime/candles/2330?date=2026-12-24&interval=1"
	first := AnswerSum(path, 200, page(`{"close":1}`, ``, "2026-12-24T17:45:00+08:00"))
	for name, c := range map[string]struct {
		same   bool
		path   string
		status int
		body   []byte
	}{
		"另一個時間":  {true, path, 200, page(`{"close":1}`, ``, "2026-12-26T08:04:55.645704788+08:00")},
		"補抓進度不同": {true, path, 200, page(`{"close":1}`, `{"state":"queued"}`, "2026-12-26T08:04:55+08:00")},
		"K 棒不同":  {false, path, 200, page(`{"close":2}`, ``, "2026-12-24T17:45:00+08:00")},
		"來源不同":   {false, path, 200, append(page(`{"close":1}`, ``, "2026-12-24T17:45:00+08:00"), ' ')},
		"狀態不同":   {false, path, 503, page(`{"close":1}`, ``, "2026-12-24T17:45:00+08:00")},
		"其他介面照比": {false, "/prices/2330", 200, page(`{"close":1}`, ``, "2026-12-26T08:04:55+08:00")},
	} {
		if got := AnswerSum(c.path, c.status, c.body) == first; got != c.same {
			t.Error(name, got)
		}
	}
}
