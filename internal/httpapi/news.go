package httpapi

import (
	"encoding/json"
	"net/http"
	"time"

	"twstock/internal/news"
)

// newsPerFeed is how many headlines of each feed the page gets: more sources
// (user, 2026-12-21) fill thirty within hours.
const newsPerFeed = 50

// newsStale is how long a feed may fail before the page says so: one or two
// missed reads are not worth a word.
const newsStale = 30 * time.Minute

type newsItem struct {
	ID          int64           `json:"id"`
	Title       string          `json:"title"`
	Summary     string          `json:"summary"`
	URL         string          `json:"url"`
	Publisher   string          `json:"publisher"`
	PublishedAt time.Time       `json:"published_at"`
	Stocks      json.RawMessage `json:"stocks"`
}

type newsFeed struct {
	Items     []newsItem `json:"items"`
	UpdatedAt *time.Time `json:"updated_at"`
	Error     string     `json:"error"`
}

// newsList is 盤後總覽's news (user, 2026-12-20): the latest headlines of
// each feed the market worker reads (internal/news), with when each was last
// read and, when it has not been for a while, why.
func (s *Server) newsList(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	feeds := map[string]*newsFeed{}
	for _, feed := range news.Feeds {
		feeds[feed] = &newsFeed{Items: []newsItem{}}
	}
	rows, err := s.S.DB.Query(ctx, `SELECT feed,id,title,summary,url,publisher,published_at,stocks FROM (
		SELECT *,row_number() OVER (PARTITION BY feed ORDER BY published_at DESC,id DESC) n FROM news_items) x
		WHERE n<=$1 ORDER BY feed,published_at DESC,id DESC`, newsPerFeed)
	if err != nil {
		s.dbError(w, err)
		return
	}
	for rows.Next() {
		var feed string
		var item newsItem
		if err = rows.Scan(&feed, &item.ID, &item.Title, &item.Summary, &item.URL, &item.Publisher, &item.PublishedAt, &item.Stocks); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		if f := feeds[feed]; f != nil {
			f.Items = append(f.Items, item)
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	rows, err = s.S.DB.Query(ctx, `SELECT feed,last_success_at,last_error,last_success_at IS NULL OR last_success_at<now()-$1::interval FROM news_feeds`, newsStale.String())
	if err != nil {
		s.dbError(w, err)
		return
	}
	for rows.Next() {
		var feed, reason string
		var success *time.Time
		var stale bool
		if err = rows.Scan(&feed, &success, &reason, &stale); err != nil {
			rows.Close()
			s.dbError(w, err)
			return
		}
		if f := feeds[feed]; f != nil {
			f.UpdatedAt = success
			if reason != "" && stale {
				f.Error = reason
			}
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		s.dbError(w, err)
		return
	}
	write(w, 200, map[string]any{"feeds": feeds, "interval_minutes": int(news.Interval / time.Minute)})
}
