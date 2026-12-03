# Intel x86_64 libm (from Android bionic)

These are the x86_64 implementations of `sin`, `cos`, `tan`, `exp`, `log`,
`log10` and `pow` that Intel contributed to Android bionic under the BSD
3-clause license (see the notice at the top of each file). They were taken
unchanged from
`https://github.com/aosp-mirror/platform_bionic/tree/android10-release/libm/x86_64`.

TradingView runs Pine on Java, whose `java.lang.Math` uses the same Intel
algorithms on x86_64. `scripts/pine-libm-translate.mjs` translates these files
into `web/src/pine-intel-libm-program.ts`, which `web/src/pine-intel-libm.ts`
executes, so that the site's Pine engine returns the same bits as TradingView
in every browser.
