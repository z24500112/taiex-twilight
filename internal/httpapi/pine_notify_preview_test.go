package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"twstock/internal/mailer"
	"twstock/internal/pinenotify"
	"twstock/internal/pinescreen"
)

// The Pine script notification page in a browser (web/tests/browser/
// pine-notify.cjs): a member, two stocks, the built site, and the
// notification worker running the real Pine engine. Opt-in, on a disposable
// schema; mail goes to a list the browser test reads back, not to anyone.
//
//	PINE_NOTIFY_PREVIEW  the built web directory to serve
//	PINE_SCREEN_DIST     the Pine engine's server files
func TestPineNotifyPreview(t *testing.T) {
	web, dist := os.Getenv("PINE_NOTIFY_PREVIEW"), os.Getenv("PINE_SCREEN_DIST")
	if web == "" || dist == "" || os.Getenv("TEST_DATABASE_URL") == "" {
		t.Skip("opt-in notification browser acceptance: set PINE_NOTIFY_PREVIEW, PINE_SCREEN_DIST and TEST_DATABASE_URL")
	}
	f := recoverySetup(t)
	pineNotifyMarket(t, f)
	f.app.WebDir = web
	f.app.AdditionalOrigins = append(f.app.AdditionalOrigins, "http://127.0.0.1:8081")
	// An ordinary member: the page is not an administrator's.
	f.sql(t, `UPDATE users SET role='member',display_name='通知驗收會員' WHERE id=$1`, f.uid)
	var mu sync.Mutex
	sent := []map[string]any{}
	f.app.MailSender = func(_ context.Context, _ mailer.Config, m mailer.Message) error {
		mu.Lock()
		defer mu.Unlock()
		files := []string{}
		for _, file := range m.Attachments {
			files = append(files, file.Name)
		}
		sent = append(sent, map[string]any{"to": m.To, "subject": m.Subject, "text": m.Text, "files": files})
		return nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	host := func() *pinescreen.Host {
		return &pinescreen.Host{Node: "node", Script: filepath.Join(dist, "pine-screen-host.cjs"), Args: pinenotify.NodeArgs(ctx, "node", dist)}
	}
	batch, quick := host(), host()
	worker := &pinenotify.Worker{S: f.app.S, Batch: []pinenotify.Runner{batch}, Quick: quick, Read: f.app.PineScreenReader(), Mail: f.app.PineNotifyMailer(), Origin: "http://127.0.0.1:8081"}
	stopped := make(chan error, 1)
	go func() { stopped <- worker.Run(ctx) }()
	defer func() { cancel(); <-stopped; batch.Close(); quick.Close() }()
	if err := worker.Beat(ctx); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/", f.app.Handler())
	base, _ := url.Parse(f.srv.URL)
	mux.HandleFunc("GET /__qa/enter", func(w http.ResponseWriter, r *http.Request) {
		for _, cookie := range f.client.client.Jar.Cookies(base) {
			c := *cookie
			c.Path = "/"
			c.HttpOnly = true
			c.SameSite = http.SameSiteStrictMode
			http.SetCookie(w, &c)
		}
		http.Redirect(w, r, "/", http.StatusSeeOther)
	})
	mux.HandleFunc("GET /__qa/mail", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		write(w, 200, map[string]any{"items": sent})
	})
	done := make(chan struct{})
	var once sync.Once
	mux.HandleFunc("POST /__qa/finish", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204); once.Do(func() { close(done) }) })
	server := &http.Server{Addr: "127.0.0.1:8081", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != http.ErrServerClosed {
			t.Log(err)
			once.Do(func() { close(done) })
		}
	}()
	t.Log("Pine notification fixture ready on http://127.0.0.1:8081/__qa/enter")
	select {
	case <-done:
	case <-time.After(30 * time.Minute):
	}
	server.Shutdown(context.Background())
}
