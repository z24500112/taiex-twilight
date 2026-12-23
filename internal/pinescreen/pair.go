package pinescreen

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"sync"
)

// Pair runs a script in the Rust engine where that engine is approved for
// it, and in the JavaScript engine otherwise. What the Rust engine does not
// finish — a script it does not support yet, one that fails, a process that
// ends — is calculated again by the JavaScript engine, whose answer counts.
type Pair struct {
	*Host
	// Rust is a Host with an Engine; nil leaves everything to the other.
	Rust *Host
	// Approved tells whether a source runs in the Rust engine.
	Approved func(ctx context.Context, source string) bool

	mu   sync.Mutex
	last *Host
}

// Run calculates one stock.
func (p *Pair) Run(ctx context.Context, job Job, read Reader) (Result, error) {
	if p.Rust != nil && p.Approved != nil && p.Approved(ctx, job.Source) {
		result, err := p.Rust.Run(ctx, job, read)
		if ctx.Err() != nil {
			return Result{}, ctx.Err()
		}
		if err == nil && result.Error == "" {
			result.Engine = "rust"
			p.used(p.Rust)
			return result, nil
		}
		// The script's own words stay out of the log.
		log.Printf("pine: %s on %s goes back to the JavaScript engine (process error %v, script error %t)", job.Symbol, job.Date, err, result.Error != "")
	}
	result, err := p.Host.Run(ctx, job, read)
	if err == nil {
		p.used(p.Host)
	}
	return result, err
}

func (p *Pair) used(h *Host) {
	p.mu.Lock()
	p.last = h
	p.mu.Unlock()
}

// Runtime names the engine of the last run: the sha256 of pine-runtime.js, or
// that of the Rust engine after "rust-".
func (p *Pair) Runtime() string {
	p.mu.Lock()
	last := p.last
	p.mu.Unlock()
	if last == nil {
		return p.Host.Runtime()
	}
	if last == p.Rust {
		return "rust-" + last.Runtime()
	}
	return last.Runtime()
}

// Close stops both processes.
func (p *Pair) Close() {
	p.Host.Close()
	if p.Rust != nil {
		p.Rust.Close()
	}
}

// SourceHash names a script without its text.
func SourceHash(source string) string {
	sum := sha256.Sum256([]byte(source))
	return hex.EncodeToString(sum[:])
}
