package pinenotify

import (
	"context"
	"log"
	"os/exec"
	"sync"
	"time"
)

var (
	permissionOnce sync.Once
	permission     bool
)

// NodeArgs are the flags a notification's Node process starts with. A
// member's script runs in that process: Node's permission model keeps it to
// reading the Pine engine's own directory, with no other files, no child
// processes and no native add-ons. A Node that does not know the flags
// (before 22.13) runs without them, and the log says so.
func NodeArgs(ctx context.Context, node, dir string) []string {
	return nodeArgs(ctx, node, dir, "--allow-worker")
}

// RustArgs are the flags of a process that gives its scripts to the Rust
// engine: it may start that program, and evaluates no script itself. The
// engine is an interpreter with no way to a file or to the network.
func RustArgs(ctx context.Context, node, dir string) []string {
	return nodeArgs(ctx, node, dir, "--allow-child-process")
}

func nodeArgs(ctx context.Context, node, dir, allow string) []string {
	// The engine runs each script in a worker thread; Node's warning about
	// allowing them would otherwise repeat in the log at every start.
	args := []string{"--permission", "--allow-fs-read=" + dir, allow, "--disable-warning=SecurityWarning"}
	permissionOnce.Do(func() {
		probe, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		permission = exec.CommandContext(probe, node, append(args, "-e", "0")...).Run() == nil
		if !permission {
			log.Printf("pine notify: %s does not accept --permission; scripts run without Node's file restrictions", node)
		}
	})
	if !permission {
		return nil
	}
	return args
}

// HostLimit is how long a notification's Node process may take over one
// stock before it is stopped and started afresh: the script's own limit and
// a minute for the process to say so itself.
const HostLimit = (StockSeconds + 60) * time.Second
