// SPDX-License-Identifier: AGPL-3.0-only

//! The clock that loops and the timing look at: the system's, and in a browser, where
//! `std::time::Instant` does not work, the page's (`performance.now()`), which whoever
//! starts the module gives it.

#[cfg(not(target_arch = "wasm32"))]
pub use std::time::Instant;

#[cfg(target_arch = "wasm32")]
pub use page::Instant;

#[cfg(target_arch = "wasm32")]
mod page {
    use std::ops::{Add, Sub};
    use std::time::Duration;

    #[link(wasm_import_module = "pine")]
    extern "C" {
        /// Milliseconds since some moment, never less than before.
        #[link_name = "clock"]
        fn milliseconds() -> f64;
    }

    /// As much of the standard one as the engine uses.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    pub struct Instant(Duration);

    impl Instant {
        pub fn now() -> Instant {
            // SAFETY: it takes and gives plain numbers.
            let ms = unsafe { milliseconds() };
            Instant(Duration::from_nanos((ms.max(0.0) * 1e6) as u64))
        }

        pub fn elapsed(self) -> Duration {
            Instant::now().0.saturating_sub(self.0)
        }
    }

    impl Add<Duration> for Instant {
        type Output = Instant;

        fn add(self, more: Duration) -> Instant {
            Instant(self.0 + more)
        }
    }

    impl Sub for Instant {
        type Output = Duration;

        fn sub(self, before: Instant) -> Duration {
            self.0.saturating_sub(before.0)
        }
    }
}
