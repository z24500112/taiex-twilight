package notify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"twstock/internal/security"
	"twstock/internal/store"
	"twstock/internal/webpush"
)

const (
	keysSetting = "webpush-vapid"
	keysPurpose = "webpush:v1"
	// TTL: a push not delivered in ten minutes is dropped; a quote that old
	// says nothing about the market now.
	TTL = 600
	// MaxFailures disables a browser that failed this many pushes in a row.
	MaxFailures = 10
)

// LoadKeys reads the site's VAPID keys, made and stored (the private key
// encrypted) the first time any service asks.
func LoadKeys(ctx context.Context, s *store.Store, vault *security.Vault) (webpush.Keys, error) {
	if vault == nil {
		return webpush.Keys{}, fmt.Errorf("缺少加密金鑰，無法使用推播")
	}
	read := func() (string, bool, error) {
		var private string
		err := s.DB.QueryRow(ctx, `SELECT coalesce(value->>'private','') FROM settings WHERE key=$1`, keysSetting).Scan(&private)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", false, nil
		}
		return private, err == nil && private != "", err
	}
	private, ok, err := read()
	if err != nil {
		return webpush.Keys{}, err
	}
	if !ok {
		keys, err := webpush.GenerateKeys()
		if err != nil {
			return webpush.Keys{}, err
		}
		raw, err := keys.Private()
		if err != nil {
			return webpush.Keys{}, err
		}
		sealed, err := vault.EncryptFor(raw, keysPurpose)
		if err != nil {
			return webpush.Keys{}, err
		}
		// Another service may have stored its keys first: everyone uses those.
		if _, err = s.DB.Exec(ctx, `INSERT INTO settings(key,value) VALUES($1,jsonb_build_object('private',$2::text,'public',$3::text)) ON CONFLICT (key) DO NOTHING`, keysSetting, sealed, keys.Public()); err != nil {
			return webpush.Keys{}, err
		}
		if private, ok, err = read(); err != nil || !ok {
			return webpush.Keys{}, fmt.Errorf("無法保存推播金鑰：%v", err)
		}
	}
	raw, err := vault.DecryptFor(private, keysPurpose)
	if err != nil {
		return webpush.Keys{}, fmt.Errorf("無法解開推播金鑰")
	}
	return webpush.ParseKeys(raw)
}

// NewSender signs pushes with the site's keys; origin is the site's public
// address, the VAPID contact when it is https.
func NewSender(ctx context.Context, s *store.Store, vault *security.Vault, origin string) (*webpush.Sender, error) {
	keys, err := LoadKeys(ctx, s, vault)
	if err != nil {
		return nil, err
	}
	subject := ""
	if u, err := url.Parse(origin); err == nil && u.Scheme == "https" && u.Host != "" {
		subject = u.Scheme + "://" + u.Host
	}
	return &webpush.Sender{Keys: keys, Subject: subject}, nil
}

// Delivery is one push to a member's browsers.
type Delivery struct {
	ID       int64     `json:"id"`
	UserID   int64     `json:"-"`
	RuleID   *int64    `json:"rule_id"`
	RuleName string    `json:"rule_name"`
	Date     string    `json:"date"`
	DataAt   time.Time `json:"data_at"`
	Hits     []Hit     `json:"symbols"`
	Title    string    `json:"title"`
	Body     string    `json:"body"`
	Sent     int       `json:"sent"`
	Failed   int       `json:"failed"`
	// Kinds are where it goes (KindBrowser, KindTelegram, KindDiscord); none
	// is the browsers alone.
	Kinds []string `json:"-"`
	// Only, when set, is the one Telegram or Discord channel it goes to.
	Only int64 `json:"-"`
	// OnlyBrowser, when set, is the one browser it goes to.
	OnlyBrowser int64 `json:"-"`
	// Task is the finished task it tells about (任務完成通知).
	Task *TaskRef `json:"task,omitempty"`
	// File makes the file a Telegram or Discord message brings; it is only
	// asked for when the member has one of those. nil without an error: none.
	File func(context.Context) (*Attachment, error) `json:"-"`
}

// DeviceResult is how one browser, Telegram chat or Discord webhook took a
// delivery: a browser by its subscription, the others by their channel.
type DeviceResult struct {
	Subscription int64  `json:"subscription,omitempty"`
	Channel      int64  `json:"channel,omitempty"`
	Kind         string `json:"kind"`
	Label        string `json:"label"`
	Status       int    `json:"status,omitempty"`
	OK           bool   `json:"ok"`
	Error        string `json:"error,omitempty"`
	// File: the message brought its file. FileError is why it did not.
	File      bool   `json:"file,omitempty"`
	FileError string `json:"file_error,omitempty"`
}

// payloadBody keeps a push within the 4 KB a push service takes.
const payloadBody = 400

// payload is what the service worker reads (web/public/notify-sw.js).
type payload struct {
	Title    string `json:"title"`
	Body     string `json:"body"`
	URL      string `json:"url"`
	Tag      string `json:"tag"`
	Delivery int64  `json:"delivery"`
}

// Deliver records d and sends it where its kinds say: a push to each of the
// member's enabled browsers, a message to each enabled Telegram chat and
// Discord webhook; then records how each took it. A member with none still
// gets the record.
func Deliver(ctx context.Context, s *store.Store, sender *webpush.Sender, messenger *Messenger, d Delivery) (Delivery, error) {
	hits, _ := json.Marshal(d.Hits)
	if d.Hits == nil {
		hits = []byte("[]")
	}
	var dataAt any
	if !d.DataAt.IsZero() {
		dataAt = d.DataAt
	}
	var task any
	if d.Task != nil {
		task, _ = json.Marshal(d.Task)
	}
	if err := s.DB.QueryRow(ctx, `INSERT INTO notify_deliveries(user_id,rule_id,rule_name,date,data_at,symbols,title,body,task) VALUES($1,$2,$3,$4::date,$5,$6,$7,$8,$9) RETURNING id`,
		d.UserID, d.RuleID, d.RuleName, d.Date, dataAt, hits, d.Title, d.Body, task).Scan(&d.ID); err != nil {
		return d, err
	}
	kinds := d.Kinds
	if len(kinds) == 0 {
		kinds = []string{KindBrowser}
	}
	browsers, others := false, []string{}
	for _, k := range kinds {
		if k == KindBrowser {
			browsers = d.Only == 0
		} else {
			others = append(others, k)
		}
	}
	channels := []channel{}
	if len(others) > 0 && messenger != nil {
		var err error
		if channels, err = loadChannels(ctx, s, d.UserID, others, d.Only); err != nil {
			return d, err
		}
	}
	browserOnly := ""
	if !browsers || sender == nil {
		browserOnly = " AND false"
	}
	rows, err := s.DB.Query(ctx, `SELECT id,endpoint,p256dh,auth,label FROM notify_subscriptions WHERE user_id=$1 AND disabled_at IS NULL AND stopped_at IS NULL AND ($2=0 OR id=$2)`+browserOnly+` ORDER BY id`, d.UserID, d.OnlyBrowser)
	if err != nil {
		return d, err
	}
	type device struct {
		id    int64
		sub   webpush.Subscription
		label string
	}
	devices := []device{}
	for rows.Next() {
		var v device
		if err := rows.Scan(&v.id, &v.sub.Endpoint, &v.sub.P256dh, &v.sub.Auth, &v.label); err != nil {
			rows.Close()
			return d, err
		}
		devices = append(devices, v)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return d, err
	}
	tag, topic, ttl := "notify-test", "test", TTL
	switch {
	case d.RuleID != nil:
		tag, topic = "notify-rule-"+strconv.FormatInt(*d.RuleID, 10), "rule"+strconv.FormatInt(*d.RuleID, 10)
	case d.Task != nil:
		// Each task keeps its own toast.
		tag, topic, ttl = "notify-task-"+strconv.FormatInt(d.ID, 10), "task"+strconv.FormatInt(d.ID, 10), taskTTL
	}
	body, _ := json.Marshal(payload{Title: d.Title, Body: cut(d.Body, payloadBody), URL: "/?notify_delivery=" + strconv.FormatInt(d.ID, 10), Tag: tag, Delivery: d.ID})
	results := make([]DeviceResult, len(devices)+len(channels))
	var wg sync.WaitGroup
	if len(channels) > 0 {
		text := TextOf(d, messenger.Origin)
		var file *Attachment
		if d.File != nil {
			var err error
			if file, err = d.File(ctx); err != nil {
				log.Printf("notify: file of delivery %d: %v", d.ID, err)
				text.Note = "Excel 檔案沒有附上，請到網站下載。"
				if errors.Is(err, ErrLargeFile) {
					text.Note = "Excel 檔案太大，沒有附上，請到網站下載。"
				}
			}
		}
		for i, c := range channels {
			wg.Add(1)
			go func() {
				defer wg.Done()
				results[len(devices)+i] = messenger.send(ctx, s, c, text, file)
			}()
		}
	}
	for i, v := range devices {
		wg.Add(1)
		go func() {
			defer wg.Done()
			m := webpush.Message{Payload: body, TTL: ttl, Urgency: "high", Topic: topic}
			r := sender.Send(ctx, v.sub, m)
			if r.RetryAfter > 0 && r.RetryAfter <= time.Minute {
				select {
				case <-ctx.Done():
				case <-time.After(r.RetryAfter):
					r = sender.Send(ctx, v.sub, m)
				}
			}
			results[i] = DeviceResult{Subscription: v.id, Kind: KindBrowser, Label: v.label, Status: r.Status, OK: r.OK()}
			if r.Err != nil {
				results[i].Error = r.Err.Error()
			}
			var err error
			switch {
			case r.OK():
				_, err = s.DB.Exec(ctx, `UPDATE notify_subscriptions SET last_success_at=now(),failures=0,last_error='' WHERE id=$1`, v.id)
			case r.Gone:
				_, err = s.DB.Exec(ctx, `UPDATE notify_subscriptions SET disabled_at=now(),last_error=$2 WHERE id=$1`, v.id, results[i].Error)
			default:
				_, err = s.DB.Exec(ctx, `UPDATE notify_subscriptions SET failures=failures+1,last_error=$2,disabled_at=CASE WHEN failures+1>=$3 THEN now() ELSE disabled_at END WHERE id=$1`, v.id, results[i].Error, MaxFailures)
			}
			if err != nil && results[i].Error == "" {
				results[i].Error = err.Error()
			}
		}()
	}
	wg.Wait()
	for _, r := range results {
		if r.OK {
			d.Sent++
		} else {
			d.Failed++
		}
	}
	stored, _ := json.Marshal(results)
	_, err = s.DB.Exec(ctx, `UPDATE notify_deliveries SET results=$2,sent=$3,failed=$4 WHERE id=$1`, d.ID, stored, d.Sent, d.Failed)
	return d, err
}
