package httpapi

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// webVersionHeader goes with every answer of the site's API: the files the
// page of today starts with. A page that was opened with others is of an
// earlier version and asks its member to load it again (user, 2026-12-28:
// 前端更新了要像 Netflix 一樣請使用者重新整理).
const webVersionHeader = "X-Web-Version"

var webEntry = regexp.MustCompile(`<script[^>]*\bsrc="/assets/([^"]+)"|<link[^>]*\brel="stylesheet"[^>]*\bhref="/assets/([^"]+)"`)

type webVersionRead struct {
	at      time.Time
	size    int64
	version string
}

// webVersion reads it off the page itself, again whenever that changes: a
// build names its files by what is in them.
func (s *Server) webVersion() string {
	path := filepath.Join(s.WebDir, "index.html")
	info, err := os.Stat(path)
	if s.WebDir == "" || err != nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.webRead; r.at.Equal(info.ModTime()) && r.size == info.Size() {
		return r.version
	}
	page, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	names := []string{}
	for _, m := range webEntry.FindAllStringSubmatch(string(page), -1) {
		names = append(names, m[1]+m[2])
	}
	s.webRead = webVersionRead{info.ModTime(), info.Size(), strings.Join(names, " ")}
	return s.webRead.version
}
