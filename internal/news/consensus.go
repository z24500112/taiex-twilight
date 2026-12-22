package news

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The analysts' consensus the stock page's 估值 shows (user, 2026-12-22):
// 鉅亨網's 台股預估 list, one short article per FactSet survey. Its numbers
// are kept with the date and the article's id; the text is not.

// ConsensusURL is the list; tests replace it.
var ConsensusURL = cnyesBase + "tw_forecast"

// consensusStart is the list's first month (2022 has none).
const consensusStart = "2023-01-01"

const consensusPage = 30

// YearEstimate is the analysts' estimates of one year: earnings per share in
// TWD, or revenue in thousands of TWD as FactSet gives it. Prior holds the
// median before this survey, when the article states one.
type YearEstimate struct {
	Year   int      `json:"year"`
	High   *float64 `json:"high"`
	Low    *float64 `json:"low"`
	Mean   *float64 `json:"mean"`
	Median *float64 `json:"median"`
	Prior  *float64 `json:"prior,omitempty"`
}

// Consensus is one survey. A target survey has the target's range, its
// median before and the analysts' ratings; an earnings survey has the years.
type Consensus struct {
	ID          int64          `json:"-"`
	Symbol      string         `json:"-"`
	PublishedAt time.Time      `json:"-"`
	Kind        string         `json:"-"`
	Analysts    int            `json:"-"`
	Target      *float64       `json:"-"`
	TargetPrior *float64       `json:"target_prior,omitempty"`
	TargetHigh  *float64       `json:"target_high,omitempty"`
	TargetLow   *float64       `json:"target_low,omitempty"`
	Ratings     []int          `json:"ratings,omitempty"`
	EPS         []YearEstimate `json:"eps,omitempty"`
	Revenue     []YearEstimate `json:"revenue,omitempty"`
}

const consensusNumber = `(-?[\d,]+(?:\.\d+)?)`

var (
	consensusEPS = regexp.MustCompile(`共(\d+)位分析師，對.{1,40}?\((\d{4}[0-9A-Z]{0,2})-TW\)做出(\d{4})年EPS預估：中位數由` + consensusNumber +
		`元(?:上修|下修|維持)?至` + consensusNumber + `元，其中最高估值` + consensusNumber + `元，最低估值` + consensusNumber + `元(?:，預估目標價為` + consensusNumber + `元)?`)
	consensusTarget = regexp.MustCompile(`共(\d+)位分析師，對.{1,40}?\((\d{4}[0-9A-Z]{0,2})-TW\)提出目標價估值：中位數由` + consensusNumber +
		`元(?:上修|下修|維持)?至` + consensusNumber + `元.*?最高估值` + consensusNumber + `元，最低估值` + consensusNumber + `元`)
	consensusRatings = regexp.MustCompile(`積極樂觀(\d+)位、保持中立(\d+)位、保守悲觀(\d+)位`)
	consensusTitle   = regexp.MustCompile(`\((\d{4}[0-9A-Z]{0,2})-TW\)(EPS預估|目標價)`)
	consensusYear    = regexp.MustCompile(`^(\d{4})年`)
	consensusCell    = regexp.MustCompile(`^` + consensusNumber + `(?:\(` + consensusNumber + `\))?$`)
	tableRow         = regexp.MustCompile(`(?is)<tr[^>]*>(.*?)</tr>`)
	tableCell        = regexp.MustCompile(`(?is)<t[dh][^>]*>(.*?)</t[dh]>`)
	anyTag           = regexp.MustCompile(`(?s)<[^>]*>`)
)

func consensusValue(text string) *float64 {
	v, err := strconv.ParseFloat(strings.ReplaceAll(text, ",", ""), 64)
	if err != nil {
		return nil
	}
	return &v
}

func plain(fragment string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(html.UnescapeString(anyTag.ReplaceAllString(fragment, "")), "\u00a0", " ")), " ")
}

// ParseConsensus reads one article. The title, the first sentence and the
// table state the same survey; one that disagrees with itself, or whose
// wording is new, is an error: no number is guessed.
func ParseConsensus(id int64, title, content string, publishedAt time.Time) (*Consensus, error) {
	head := consensusTitle.FindStringSubmatch(title)
	if head == nil {
		return nil, fmt.Errorf("標題格式不符")
	}
	body := html.UnescapeString(content)
	text := strings.ReplaceAll(plain(body), " ", "")
	out := &Consensus{ID: id, Symbol: head[1], PublishedAt: publishedAt}
	if head[2] == "目標價" {
		m := consensusTarget.FindStringSubmatch(text)
		if m == nil {
			return nil, fmt.Errorf("目標價內文格式不符")
		}
		if m[2] != out.Symbol {
			return nil, fmt.Errorf("標題與內文的股票代號不同")
		}
		out.Kind = "target"
		out.Analysts, _ = strconv.Atoi(m[1])
		out.TargetPrior, out.Target, out.TargetHigh, out.TargetLow = consensusValue(m[3]), consensusValue(m[4]), consensusValue(m[5]), consensusValue(m[6])
		if r := consensusRatings.FindStringSubmatch(text); r != nil {
			for _, n := range r[1:] {
				count, _ := strconv.Atoi(n)
				out.Ratings = append(out.Ratings, count)
			}
		}
		if out.Analysts <= 0 || *out.Target <= 0 || *out.TargetLow > *out.Target || *out.TargetHigh < *out.Target {
			return nil, fmt.Errorf("目標價數字不合理")
		}
		return out, nil
	}
	m := consensusEPS.FindStringSubmatch(text)
	if m == nil {
		return nil, fmt.Errorf("每股盈餘內文格式不符")
	}
	if m[2] != out.Symbol {
		return nil, fmt.Errorf("標題與內文的股票代號不同")
	}
	out.Kind = "eps"
	out.Analysts, _ = strconv.Atoi(m[1])
	if m[8] != "" {
		out.Target = consensusValue(m[8])
	}
	var err error
	if out.EPS, out.Revenue, err = consensusTables(body); err != nil {
		return nil, err
	}
	year, _ := strconv.Atoi(m[3])
	median := consensusValue(m[5])
	for _, e := range out.EPS {
		if e.Year == year && e.Median != nil && *e.Median == *median && out.Analysts > 0 && (out.Target == nil || *out.Target > 0) {
			return out, nil
		}
	}
	return nil, fmt.Errorf("內文與表格的中位數不同")
}

// consensusTables reads the two estimate tables: 預估值 with the years, then
// 最高值, 最低值, 平均值 and 中位數. A value in parentheses is the one before
// this survey. The table of past years is not read: the site has its own.
func consensusTables(body string) (eps, revenue []YearEstimate, err error) {
	var current *[]YearEstimate
	for _, row := range tableRow.FindAllStringSubmatch(body, -1) {
		var cells []string
		for _, cell := range tableCell.FindAllStringSubmatch(row[1], -1) {
			cells = append(cells, strings.ReplaceAll(plain(cell[1]), " ", ""))
		}
		if len(cells) < 2 {
			continue
		}
		if strings.HasPrefix(cells[0], "預估值") || strings.HasPrefix(cells[0], "項目") {
			current = nil
			if strings.HasPrefix(cells[0], "項目") {
				continue
			}
			target := &eps
			if strings.Contains(cells[0], "千元") {
				target = &revenue
			}
			if len(*target) > 0 {
				return nil, nil, fmt.Errorf("預估表格重複")
			}
			for _, cell := range cells[1:] {
				y := consensusYear.FindStringSubmatch(cell)
				if y == nil {
					return nil, nil, fmt.Errorf("預估表格的年度無法辨識")
				}
				year, _ := strconv.Atoi(y[1])
				*target = append(*target, YearEstimate{Year: year})
			}
			current = target
			continue
		}
		if current == nil {
			continue
		}
		var pick func(*YearEstimate) **float64
		switch cells[0] {
		case "最高值":
			pick = func(e *YearEstimate) **float64 { return &e.High }
		case "最低值":
			pick = func(e *YearEstimate) **float64 { return &e.Low }
		case "平均值":
			pick = func(e *YearEstimate) **float64 { return &e.Mean }
		case "中位數":
			pick = func(e *YearEstimate) **float64 { return &e.Median }
		default:
			continue
		}
		for i, cell := range cells[1:] {
			if i >= len(*current) {
				return nil, nil, fmt.Errorf("預估表格的欄數不符")
			}
			m := consensusCell.FindStringSubmatch(cell)
			if m == nil {
				continue // a year the analysts have not estimated
			}
			*pick(&(*current)[i]) = consensusValue(m[1])
			if cells[0] == "中位數" && m[2] != "" {
				(*current)[i].Prior = consensusValue(m[2])
			}
		}
	}
	if len(eps) == 0 {
		return nil, nil, fmt.Errorf("找不到每股盈餘預估表格")
	}
	return eps, revenue, nil
}

type unreadArticle struct {
	ID     int64  `json:"id"`
	Reason string `json:"reason"`
}

// fetchConsensus reads the list's articles published from start until end.
func fetchConsensus(ctx context.Context, client *http.Client, start, end time.Time, pause time.Duration) (found []*Consensus, unread []unreadArticle, total int, err error) {
	seen := map[int64]bool{}
	for page, last := 1, 1; page <= last && page <= 40; page++ {
		body, err := get(ctx, client, fmt.Sprintf("%s?startAt=%d&endAt=%d&limit=%d&page=%d", ConsensusURL, start.Unix(), end.Unix(), consensusPage, page), "鉅亨網")
		if err != nil {
			return nil, nil, 0, err
		}
		var list struct {
			Items *struct {
				LastPage int `json:"last_page"`
				Data     []struct {
					NewsID    int64  `json:"newsId"`
					Title     string `json:"title"`
					Content   string `json:"content"`
					PublishAt int64  `json:"publishAt"`
				} `json:"data"`
			} `json:"items"`
		}
		if json.Unmarshal(body, &list) != nil || list.Items == nil {
			return nil, nil, 0, &SourceError{"鉅亨網的格式無法解析"}
		}
		last = list.Items.LastPage
		for _, n := range list.Items.Data {
			if n.NewsID <= 0 || n.PublishAt <= 0 || seen[n.NewsID] {
				continue
			}
			seen[n.NewsID] = true
			total++
			c, err := ParseConsensus(n.NewsID, n.Title, n.Content, time.Unix(n.PublishAt, 0))
			if err != nil {
				unread = append(unread, unreadArticle{n.NewsID, err.Error()})
				continue
			}
			found = append(found, c)
		}
		if page < last {
			select {
			case <-ctx.Done():
				return nil, nil, 0, ctx.Err()
			case <-time.After(pause):
			}
		}
	}
	return found, unread, total, nil
}

// PollConsensus reads this month's surveys and, while earlier months are
// missing, one of them, the newest first. A month is complete once it was
// read after it ended.
func (p *Poller) PollConsensus(ctx context.Context) error {
	now := p.now().In(taipei)
	current := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, taipei)
	if _, err := p.S.DB.Exec(ctx, `INSERT INTO consensus_months(month,next_attempt) SELECT g::date,$3 FROM generate_series($1::date,$2::date,interval '1 month') g ON CONFLICT DO NOTHING`,
		consensusStart, current.Format(time.DateOnly), now); err != nil {
		return err
	}
	months := []time.Time{current}
	var earlier *time.Time
	if err := p.S.DB.QueryRow(ctx, `SELECT max(month) FROM consensus_months WHERE NOT complete AND month<$1::date AND next_attempt<=$2`,
		current.Format(time.DateOnly), now).Scan(&earlier); err != nil {
		return err
	}
	if earlier != nil {
		months = append(months, time.Date(earlier.Year(), earlier.Month(), 1, 0, 0, 0, 0, taipei))
	}
	var failures []error
	for _, month := range months {
		if err := p.readConsensus(ctx, month, now); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			failures = append(failures, fmt.Errorf("%s：%w", month.Format("2006-01"), err))
		}
	}
	return errors.Join(failures...)
}

func (p *Poller) readConsensus(ctx context.Context, month, now time.Time) error {
	key := month.Format(time.DateOnly)
	start, end := month, month.AddDate(0, 1, 0)
	if !now.Before(month) && now.Before(end) {
		// The running month: from the last article kept, less a day.
		var latest *time.Time
		if err := p.S.DB.QueryRow(ctx, `SELECT max(published_at) FROM consensus_estimates WHERE published_at>=$1`, month).Scan(&latest); err != nil {
			return err
		}
		if latest != nil {
			start = latest.Add(-24 * time.Hour)
		}
		end = now
	}
	found, unread, _, err := fetchConsensus(ctx, p.client(), start, end, p.consensusPause())
	if err != nil {
		p.S.DB.Exec(ctx, `UPDATE consensus_months SET next_attempt=$2,error=left($3,200) WHERE month=$1`, key, now.Add(time.Hour), err.Error())
		return err
	}
	tx, err := p.S.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, c := range found {
		detail, err := json.Marshal(c)
		if err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO consensus_estimates(news_id,symbol,published_at,kind,analysts,target,detail) VALUES($1,$2,$3,$4,$5,$6,$7)
			ON CONFLICT(news_id) DO UPDATE SET symbol=excluded.symbol,published_at=excluded.published_at,kind=excluded.kind,analysts=excluded.analysts,
			target=excluded.target,detail=excluded.detail`, c.ID, c.Symbol, c.PublishedAt, c.Kind, c.Analysts, c.Target, detail); err != nil {
			return err
		}
	}
	// Articles not read before stay listed until a later reading keeps them.
	notes, _ := json.Marshal(append([]unreadArticle{}, unread...))
	if _, err = tx.Exec(ctx, `UPDATE consensus_months m SET error='',complete=$3,
		articles=(SELECT count(*) FROM consensus_estimates WHERE published_at>=$4 AND published_at<$5),
		unread=(SELECT COALESCE(jsonb_agg(DISTINCT u),'[]') FROM jsonb_array_elements(m.unread||$2::jsonb) u
		 WHERE NOT EXISTS(SELECT 1 FROM consensus_estimates e WHERE e.news_id=(u->>'id')::bigint)) WHERE month=$1`,
		key, notes, !now.Before(month.AddDate(0, 1, 0)), month, month.AddDate(0, 1, 0)); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err == nil && len(unread) > 0 {
		log.Printf("consensus %s：%d 則讀不懂，第一則 %d：%s", month.Format("2006-01"), len(unread), unread[0].ID, unread[0].Reason)
	}
	return err
}
