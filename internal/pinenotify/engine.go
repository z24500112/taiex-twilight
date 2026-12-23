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
// the notifications:
//
//   - mode: "auto" (the scripts compared with the JavaScript engine run in
//     the Rust engine, the others in the JavaScript engine), "javascript" (all
//     in the JavaScript engine) or "rust" (all tried in the Rust engine
//     first). An administrator's choice; none is "auto".
//   - engine and scripts: the build of the Rust engine (its sha256) and the
//     scripts (theirs) it gave the same results for, stock by stock. A new
//     build or an edited script waits to be compared again.
const EngineSetting = "pine-rust-engine"

// Modes of EngineSetting.
const (
	ModeAuto       = "auto"
	ModeJavaScript = "javascript"
	ModeRust       = "rust"
)

// Approved reads the setting for each stock: it is one indexed row against
// seconds of calculation, and a change counts from the next stock on.
func Approved(s *store.Store, engine string) func(ctx context.Context, source string) bool {
	return func(ctx context.Context, source string) bool {
		var found bool
		err := s.DB.QueryRow(ctx, `SELECT coalesce((SELECT CASE coalesce(value->>'mode','auto') WHEN 'rust' THEN true WHEN 'auto' THEN coalesce(value->>'engine'=$2 AND value->'scripts' ? $3,false) ELSE false END
			FROM settings WHERE key=$1),false)`, EngineSetting, engine, pinescreen.SourceHash(source)).Scan(&found)
		if err != nil && ctx.Err() == nil {
			log.Printf("pine notify: the engine setting: %v", err)
		}
		return err == nil && found
	}
}

// NewHost is a notification's calculation: the JavaScript engine in dir, and
// the Rust engine where it is installed and approved for the script.
func NewHost(ctx context.Context, s *store.Store, node, dir string) *pinescreen.Pair {
	script := filepath.Join(dir, "pine-screen-host.cjs")
	pair := &pinescreen.Pair{Host: &pinescreen.Host{Node: node, Script: script, Args: NodeArgs(ctx, node, dir), Limit: HostLimit}}
	if engine, hash := FindRust(dir); hash != "" {
		pair.Rust = &pinescreen.Host{Node: node, Script: script, Engine: engine, Args: RustArgs(ctx, node, dir), Limit: HostLimit}
		pair.Approved = Approved(s, hash)
	}
	return pair
}

// FindRust is the Rust engine in dir and its sha256, or nothing.
func FindRust(dir string) (path, hash string) {
	path = filepath.Join(dir, RustEngine)
	f, err := os.Open(path)
	if err != nil {
		return "", ""
	}
	defer f.Close()
	sum := sha256.New()
	if _, err = io.Copy(sum, f); err != nil {
		return "", ""
	}
	return path, hex.EncodeToString(sum.Sum(nil))
}
