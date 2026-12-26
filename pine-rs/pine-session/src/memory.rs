// SPDX-License-Identifier: AGPL-3.0-only

//! A limit on the memory of the process (`--memory-limit <megabytes>`, 2048
//! by default): a script can ask for a window or a collection of any size,
//! and the computer that runs the site is the one that runs its scripts
//! (M2 phase 8 met a script asking for 12 TB). Past the limit the run is
//! answered with an error and the process ends; its host starts another.

use std::alloc::{GlobalAlloc, Layout, System};
#[cfg(not(target_arch = "wasm32"))]
use std::io::Write;
#[cfg(not(target_arch = "wasm32"))]
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The exit code of a process that reached its limit.
pub const EXIT: i32 = 3;

pub struct Limited;

static USED: AtomicUsize = AtomicUsize::new(0);
static LIMIT: AtomicUsize = AtomicUsize::new(2048 << 20);
/// The bytes in use at which the run is stopped: the limit, and what was in use
/// when it began and is not its own.
static MOST: AtomicUsize = AtomicUsize::new(2048 << 20);

/// Sets the limit, in megabytes.
pub fn limit(megabytes: usize) {
    LIMIT.store(megabytes.saturating_mul(1 << 20), Ordering::Relaxed);
    begin(used());
}

/// The bytes in use.
pub fn used() -> usize {
    USED.load(Ordering::Relaxed)
}

/// A run begins; `own`: what of the bytes in use it would have in a process of its
/// own too. It may then use as many more as there.
pub fn begin(own: usize) {
    let before = used().saturating_sub(own);
    let most = LIMIT.load(Ordering::Relaxed).saturating_add(before);
    MOST.store(most, Ordering::Relaxed);
}

/// Counts `size` more bytes. One thread allocates (the first only waits for
/// the engine's): a load and a store instead of a locked addition, which
/// every allocation would pay.
fn grow(size: usize) {
    let used = USED.load(Ordering::Relaxed).saturating_add(size);
    if used > MOST.load(Ordering::Relaxed) {
        stop();
    }
    USED.store(used, Ordering::Relaxed);
}

fn shrink(size: usize) {
    USED.store(
        USED.load(Ordering::Relaxed).saturating_sub(size),
        Ordering::Relaxed,
    );
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "pine")]
extern "C" {
    /// The page throws: the instance is done with.
    fn out_of_memory() -> !;
}

#[cfg(target_arch = "wasm32")]
#[cold]
fn stop() -> ! {
    // SAFETY: it does not come back.
    unsafe { out_of_memory() }
}

/// Nothing may be allocated here, nor the buffered standard output used.
#[cfg(not(target_arch = "wasm32"))]
#[cold]
fn stop() -> ! {
    // On a line of its own, whatever was written so far.
    let message = b"\n{\"kind\":\"error\",\"message\":\"not supported yet: a script that needs this much memory\"}\n";
    #[cfg(windows)]
    let mut out = {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        let handle = std::io::stdout().as_raw_handle();
        // SAFETY: the standard output's handle, never closed here.
        ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(handle) })
    };
    #[cfg(unix)]
    let mut out = {
        use std::os::fd::FromRawFd;
        // SAFETY: the standard output, never closed here.
        ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(1) })
    };
    let _ = out.write_all(message);
    std::process::exit(EXIT)
}

// SAFETY: every call goes to the system's allocator as is.
unsafe impl GlobalAlloc for Limited {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        System.alloc(layout)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        grow(layout.size());
        System.alloc_zeroed(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        shrink(layout.size());
        System.dealloc(ptr, layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        shrink(layout.size());
        grow(size);
        System.realloc(ptr, layout, size)
    }
}
