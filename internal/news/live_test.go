package news

import (
	"context"
	"net/http"
	"os"
	"testing"
	"time"
)

// TestLiveSources reads every real source once and says how many headlines
// each gives: run it with NEWS_LIVE=1 after changing a source.
func TestLiveSources(t *testing.T) {
	if os.Getenv("NEWS_LIVE") != "1" {
		t.Skip("set NEWS_LIVE=1 to read the real sources")
	}
	client := &http.Client{Timeout: 20 * time.Second}
	at := time.Now()
	for _, feed := range Feeds {
		for _, src := range Sources[feed] {
			items, err := fetchSource(context.Background(), client, src, at)
			summarized, newest := 0, time.Time{}
			for _, item := range items {
				if item.Summary != "" {
					summarized++
				}
				if item.PublishedAt.After(newest) {
					newest = item.PublishedAt
				}
			}
			if err != nil || len(items) == 0 {
				t.Errorf("%s %s: %d 則, %v", feed, src.Name, len(items), err)
				continue
			}
			t.Logf("%-13s %-12s %3d 則，%3d 則有摘要，最新 %s", feed, src.Name, len(items), summarized, newest.In(taipei).Format("01/02 15:04"))
		}
		items, err := Fetch(context.Background(), client, feed, at)
		t.Logf("%s 合併後 %d 則 %v", feed, len(items), err)
	}
}
