package pinenotify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log"
	"os"
	"path/filepath"

	"twstock/internal/pinescreen"
	"twstock/internal/store"
)

// RustEngine is the file name of the Rust Pine engine beside the server's
// JavaScript one.
const RustEngine = "pine-host"

// EngineSetting is the row of settings that says which Pine engine calculates
// the notifications, {"engine":"javascript"} or {"engine":"rust"}: an
// administrator's choice (設定 › 腳本通知引擎). Without it, the JavaScript
// engine.
const EngineSetting = "pine-notify-engine"

const (
	EngineJavaScript = "javascript"
	EngineRust       = "rust"
)

// UsesRust reads the setting for each stock: it is one indexed row against
// seconds of calculation, and a change counts from the next stock on.
func UsesRust(s *store.Store) func(ctx context.Context) bool {
	return func(ctx context.Context) bool {
		var rust bool
		err := s.DB.QueryRow(ctx, `SELECT coalesce((SELECT value->>'engine'=$2 FROM settings WHERE key=$1),false)`, EngineSetting, EngineRust).Scan(&rust)
		if err != nil && ctx.Err() == nil {
			log.Printf("pine notify: the engine setting: %v", err)
		}
		return err == nil && rust
	}
}

// NewHost is a notification's calculation: the JavaScript engine in dir, and
// the Rust engine where it is installed and chosen.
func NewHost(ctx context.Context, s *store.Store, node, dir string) *pinescreen.Pair {
	script := filepath.Join(dir, "pine-screen-host.cjs")
	pair := &pinescreen.Pair{Host: &pinescreen.Host{Node: node, Script: script, Args: NodeArgs(ctx, node, dir), Limit: HostLimit}}
	if engine, hash := FindRust(dir); hash != "" {
		pair.Rust = &pinescreen.Host{Node: node, Script: script, Engine: engine, Args: RustArgs(ctx, node, dir), Limit: HostLimit}
		pair.UseRust = UsesRust(s)
	}
	return pair
}

// FindRust is the Rust engine in dir and its sha256, or nothing.
func FindRust(dir string) (path, hash string) {
	path = filepath.Join(dir, RustEngine)
	if hash = fileSum(path); hash == "" {
		return "", ""
	}
	return path, hash
}

func fileSum(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	sum := sha256.New()
	if _, err = io.Copy(sum, f); err != nil {
		return ""
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// EnginesIn names the engines in dir that a stock is calculated in at the
// time: the JavaScript engine and the program around it, and the Rust engine
// while it is the one chosen.
func EnginesIn(s *store.Store, dir string) func(ctx context.Context) string {
	host := fileSum(filepath.Join(dir, "pine-screen-host.cjs"))
	script := fileSum(filepath.Join(dir, "pine-runtime.js"))
	_, rust := FindRust(dir)
	chosen := UsesRust(s)
	return func(ctx context.Context) string {
		if host == "" || script == "" {
			return ""
		}
		name := host[:16] + "-" + script[:16]
		if rust != "" && chosen(ctx) {
			name += "-" + rust[:16]
		}
		return name
	}
}
