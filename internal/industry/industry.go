// Package industry names the one industry a stock belongs to: 熱力圖 and
// 資金流向 group by it.
package industry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"

	"twstock/internal/store"
)

// The exchanges' lists give many stocks two or three categories, one of them
// a wide one: 台積電 is both 半導體業 and 電子工業 (250 stocks on 2026-12-23).
// 熱力圖 groups by the narrow one (user, 2026-12-23).
var (
	wideIndustries = map[string]string{"電子工業": "其他電子業", "化學生技醫療": "生技醫療業", "其他": "其他", "創新板股票": "創新板", "創新版股票": "創新板"}
	// The two markets write the same industry in two ways.
	industryNames = map[string]string{"其他電子類": "其他電子業", "電子通路類": "電子通路業", "金融業": "金融保險", "觀光事業": "觀光餐旅",
		"數位雲端類": "數位雲端", "電子商務業": "數位雲端", "綠能環保類": "綠能環保", "居家生活類": "居家生活", "運動休閒類": "運動休閒", "農業科技": "農業科技業"}
)

// Narrow picks a stock's industry from its categories, newest first.
func Narrow(categories []string) string {
	wide := ""
	for _, c := range categories {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if name, ok := wideIndustries[c]; ok {
			if wide == "" || wide == "其他" {
				wide = name
			}
			continue
		}
		if name, ok := industryNames[c]; ok {
			return name
		}
		return c
	}
	return wide
}

// Cache keeps each stock's narrow industry; the lists change a few times a
// month.
type Cache struct {
	mu   sync.Mutex
	at   time.Time
	list map[string]string
}

const cacheFor = time.Hour

// Names are the industries by symbol, read again after an hour.
func (c *Cache) Names(ctx context.Context, s *store.Store) (map[string]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.list != nil && time.Since(c.at) < cacheFor {
		return c.list, nil
	}
	list, err := Load(ctx, s)
	if err != nil {
		return nil, err
	}
	c.list, c.at = list, time.Now()
	return list, nil
}

// Load reads the industries by symbol; a stock in none is left out.
func Load(ctx context.Context, s *store.Store) (map[string]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT symbol,array_agg(COALESCE(payload->>'industry_category','') ORDER BY date DESC,revision DESC,record_key) FROM dataset_records WHERE dataset='TaiwanStockInfo' GROUP BY symbol`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := map[string]string{}
	for rows.Next() {
		var symbol string
		var categories []string
		if err := rows.Scan(&symbol, &categories); err != nil {
			return nil, err
		}
		if name := Narrow(categories); name != "" {
			list[symbol] = name
		}
	}
	return list, rows.Err()
}

// Signature tells one classification from another.
func Signature(names map[string]string) string {
	pairs := make([]string, 0, len(names))
	for symbol, name := range names {
		pairs = append(pairs, symbol+"="+name)
	}
	slices.Sort(pairs)
	sum := sha256.Sum256([]byte(strings.Join(pairs, "\n")))
	return hex.EncodeToString(sum[:6])
}
