import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { relative, resolve } from 'node:path'
import type { Plugin } from 'vite'
import { assertPineRelease, coverageCSV, parityDirectory, parityKinds, taiwanPineReleaseScope } from './scripts/pine-coverage.mjs'
import { assertBrowserEngine } from './scripts/pine-browser-engine.mjs'

const webRoot = fileURLToPath(new URL('.', import.meta.url))
const reportNames = [...parityKinds.map(kind=>['pine-'+kind+'-parity.json',kind]),['pine-drawing-limits.json','drawing-limits'],
  ['pine-dataset-syntax.json','dataset-syntax']]
/** The Rust engine (pine-rs/) of the notifications and of the browsers, as
 *  paths from the repository: what `cargo build` needs, and how the module
 *  for the browsers is built. */
function rustSources(root: string) {
  const top = resolve(root,'pine-rs')
  if (!existsSync(top)) return []
  const crates = readdirSync(top).filter(name=>existsSync(resolve(top,name,'Cargo.toml'))).sort()
  return ['pine-rs/Cargo.toml','pine-rs/Cargo.lock',...['pine-rs/tools/build-wasm.mjs'].filter(name=>existsSync(resolve(root,name))),...crates.flatMap(name=>['pine-rs/'+name+'/Cargo.toml','pine-rs/'+name+'/src'])]
}
// Explicit client build inputs only. Account data and deployment secrets never belong here.
function clientSources() {
  const entries = readdirSync(webRoot).filter(name =>
    ['src', 'public', 'scripts', 'index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts'].includes(name)
    || /^pine-[\w-]+\.(?:ts|md|mjs|json)$/.test(name))
  const reports = [...reportNames.map(([name])=>name),'pine-corpus.json','pine-corpus-loop-timing-20261127.json','pine-taiwan-sessions.json','pine-taiwan-weekly-monthly.json',
    'pine-taiwan-calculated-bars.json','pine-taiwan-earnings.json','pine-taiwan-eps-fields.json','pine-taiwan-financial-eps.json',
    'pine-taiwan-financial-filings.json','pine-taiwan-issuer-eps.json','pine-taiwan-share-basis.json','pine-taiwan-gwc-costs.json',
    'pine-taiwan-ttm.json','pine-taiwan-calendar-multiples.json','pine-taiwan-ticker-context.json','pine-taiwan-ticker-inherit.json',
    'pine-taiwan-ticker-stock-options.json','pine-taiwan-clock-boundaries.json','pine-taiwan-clock-composition.json','pine-taiwan-price-sources.json','pine-taiwan-peer-prices.json',
    'pine-taiwan-currency-literals.json','pine-taiwan-dollar.json','pine-taiwan-weekdays.json','pine-taiwan-peer-calendar.json',
    'pine-taiwan-volume-history.json','pine-taiwan-timeframe-flags.json','pine-taiwan-true-range.json','pine-taiwan-named-palette.json','pine-taiwan-corporate-calendar.json',
    'pine-taiwan-halts.json','pine-taiwan-price-grid.json','pine-taiwan-symbols.json','pine-taiwan-issuer-profiles.json','pine-taiwan-share-actions.json',
    'pine-taiwan-rights-terms.json','pine-taiwan-self-actions.json','pine-taiwan-3321-capital.json','pine-taiwan-lower-timeframes.json',
    'pine-taiwan-period-intrabars.json','pine-taiwan-libraries.json','pine-taiwan-relative-v3.json','pine-taiwan-library-legend.json','pine-taiwan-for.json','pine-taiwan-boolean.json',
    'pine-taiwan-trend-events.json','pine-taiwan-plot-offset.json','pine-taiwan-oscillators.json','pine-taiwan-bands.json','pine-taiwan-direction.json',
    'pine-taiwan-exits.json','pine-taiwan-minute-exits.json','pine-taiwan-request-budget.json','pine-taiwan-nested-requests.json',
    'pine-taiwan-zigzag.json','pine-taiwan-zigzag-projections.json','pine-taiwan-zigzag-updates.json',
    'pine-taiwan-zigzag-periods.json','pine-taiwan-zigzag-inputs.json','pine-taiwan-zigzag-sampled.json',
    'pine-taiwan-renko.json','pine-taiwan-synthetic-intrabars.json',
    'pine-taiwan-atr-windows.json','pine-taiwan-request-count.json','pine-taiwan-series-windows.json','pine-taiwan-quartiles.json','pine-taiwan-pivot-levels.json','pine-taiwan-legacy-merge-options.json','pine-taiwan-hour-data.json',
    'pine-taiwan-panel-constants.json','pine-taiwan-timeframe-seconds.json','pine-taiwan-timeframe-arguments.json','pine-taiwan-chart-types.json',
    'pine-taiwan-calendar-transitions.json','pine-taiwan-legacy-calendar-deltas.json',
    'pine-taiwan-declared-main-period.json',
    'pine-taiwan-nested-ticker.json','pine-taiwan-exchange-volume.json','pine-taiwan-price-arrows.json','pine-tsmc-filing-shares.json','pine-taiwan-trade-records.json','pine-taiwan-trade-values.json',
    'pine-taiwan-issuer-equity.json','pine-taiwan-currency-codes.json','pine-taiwan-candle-paths-v6.json','pine-taiwan-candle-paths-v6-legend.json','pine-taiwan-v6-looks-legend.json',
    'pine-taiwan-common-shares.json','pine-taiwan-annual-shares.json','pine-taiwan-profile-capital.json','pine-taiwan-profile-capital-legend.json',
    'pine-taiwan-book-value.json',
    'pine-taiwan-range-boxes.json', 'pine-taiwan-range-boxes-legend.json',
    'pine-taiwan-weekly-inputs.json',
    'pine-taiwan-strokes.json','pine-taiwan-strokes-legend.json',
    'pine-taiwan-enum-inputs.json','pine-taiwan-enum-inputs-legend.json',
    'pine-taiwan-active-inputs.json','pine-taiwan-active-inputs-legend.json','pine-taiwan-footprint-rows.json','pine-taiwan-footprint-rows-legend.json',
    'pine-taiwan-resolution-units.json','pine-taiwan-fiscal-growth.json','pine-taiwan-history-buffers.json','pine-taiwan-momentum.json',
    'pine-taiwan-regular-minutes.json','pine-taiwan-minute-evidence.json','pine-taiwan-script-names.json',
    'pine-taiwan-table-cells.json','pine-taiwan-table-cells-legend.json',
    'pine-taiwan-table-rows.json','pine-taiwan-table-rows-legend.json',
    'pine-taiwan-table-indices.json','pine-taiwan-table-indices-legend.json',
    'pine-taiwan-balance-sheets.json','pine-taiwan-drawing-arrays.json','pine-taiwan-account-currency.json','pine-taiwan-volume-indicators.json','pine-taiwan-calculation-modes.json','pine-taiwan-holder-profiles.json','pine-taiwan-holder-profiles-legend.json','pine-taiwan-equity-extremes.json','pine-taiwan-equity-arithmetic.json','pine-taiwan-margin-calls.json',
    'pine-taiwan-cross-ranges.json','pine-taiwan-mode-library.json','pine-taiwan-balance-ratios.json','pine-taiwan-financial-precision.json',
    'pine-taiwan-half-year-balances.json','pine-taiwan-half-year-workspace.json','pine-taiwan-honhai-equity-accounts.json',
    'pine-taiwan-filed-sources.json','pine-taiwan-filed-source-workspace.json',
    'pine-taiwan-quarterly-sources.json','pine-taiwan-quarterly-source-workspace.json',
    'pine-taiwan-quarterly-precision.json','pine-taiwan-quarterly-precision-workspace.json',
    'pine-taiwan-function-overloads.json','pine-taiwan-function-overloads-workspace.json',
    'pine-taiwan-method-dispatch.json','pine-taiwan-method-dispatch-workspace.json',
    'pine-taiwan-collection-loops.json','pine-taiwan-collection-loops-workspace.json',
    'pine-taiwan-adjusted-weeks.json','pine-taiwan-week-replay.json','pine-taiwan-adjusted-weeks-current.json','pine-taiwan-week-replay-current.json','pine-taiwan-closed-windows.json','pine-taiwan-trade-minutes.json',
    'pine-taiwan-color-channels.json','pine-taiwan-named-palette-20261203.json','pine-taiwan-currency-codes-20261203.json',
    'pine-taiwan-oca-fills.json','pine-taiwan-mixed-oca-20261203.json','pine-taiwan-strategy-constants-20261203.json',
    'pine-taiwan-cross-market-fills.json','pine-taiwan-field-selectors-v6-20261203.json','pine-taiwan-hourly-arrays.json',
    'pine-taiwan-color-channels-oca.json','pine-taiwan-named-palette-oca-20261203.json','pine-taiwan-currency-codes-oca-20261203.json',
    'pine-taiwan-honhai-equity-window.json','pine-taiwan-honhai-equity-workspace.json',
    'pine-taiwan-equity-ticker-options.json','pine-taiwan-profit-margins.json','pine-taiwan-revenue-costs.json','pine-taiwan-chart-endpoints.json','pine-taiwan-timestamps.json','pine-taiwan-polylines.json','pine-taiwan-polyline-collection.json','pine-taiwan-polyline-allocation.json',
    'pine-taiwan-signed-volume.json','pine-taiwan-nested-stock-history.json','pine-taiwan-signed-volume-repeat.json','pine-taiwan-tuple-controls.json',
    'pine-taiwan-minute-constituents.json','pine-taiwan-display.json','pine-taiwan-display-legend.json','pine-taiwan-session-flags.json','pine-taiwan-hour-grid.json','pine-taiwan-assignments.json','pine-taiwan-typed-assignments.json',
    'pine-taiwan-strategy-account.json','pine-taiwan-strategy-fees.json','pine-taiwan-strategy-sizing.json','pine-taiwan-strategy-positions.json',
    'pine-taiwan-volume-pressure.json','pine-taiwan-window-momentum.json','pine-taiwan-signal-markers.json','pine-taiwan-marker-glyphs.json','pine-taiwan-stock-sizes.json',
    'pine-taiwan-drawing-constants.json',
    'pine-taiwan-stochastic.json','pine-taiwan-weekly-benchmark.json','pine-taiwan-etf-volume.json',
    'pine-taiwan-field-selectors.json','pine-taiwan-weekly-merge-inputs.json','pine-taiwan-price-math.json',
    'pine-taiwan-strategy-constants.json','pine-taiwan-mixed-oca.json','pine-taiwan-volume-format.json','pine-taiwan-volume-format-legend.json',
    'pine-taiwan-format-constants.json','pine-taiwan-quote-strings.json',
    'pine-taiwan-twenty-week.json','pine-taiwan-trix.json','pine-taiwan-plot-styles.json','pine-taiwan-candle-paths.json',
    'pine-taiwan-missing-series.json','pine-taiwan-risk.json','pine-taiwan-legacy-risk.json','pine-taiwan-arrays.json',
    'pine-taiwan-collections.json','pine-taiwan-vwap.json','pine-taiwan-volume-periods.json','pine-taiwan-inputs.json','pine-taiwan-legacy-params.json',
    'pine-taiwan-request-expressions.json','pine-taiwan-nested-expressions.json','pine-taiwan-nested-ltf.json','pine-taiwan-nested-arguments.json',
    'pine-taiwan-nested-merges.json','pine-taiwan-declaration.json','pine-taiwan-bar-states.json',
    'pine-taiwan-function-history.json','pine-taiwan-scope-history.json','pine-taiwan-weighted-indicators.json','pine-taiwan-drawings.json',
    'pine-taiwan-runtime-locations.json',
    'pine-taiwan-tables.json','pine-taiwan-plot-budget.json','pine-taiwan-legacy-colors.json','pine-taiwan-strings.json','pine-tsmc-fiscal-periods.json',
    'pine-taiwan-intrabar-objects.json',
    'pine-taiwan-live-intrabars.json',
    'pine-taiwan-color-series.json','pine-taiwan-color-calls.json','pine-taiwan-format-types.json','pine-taiwan-iteration.json',
    'pine-taiwan-loop-data.json','pine-taiwan-source-lines.json','pine-taiwan-legacy-type-checks.json','pine-taiwan-legacy-ranks.json',
    'pine-taiwan-conditional-limits.json','pine-taiwan-close-oca.json','pine-taiwan-stop-limit.json','pine-taiwan-legacy-stop-limit.json']
    .filter(name=>existsSync(new URL(name,parityDirectory)))
  const replayScripts=readdirSync(resolve(webRoot,'tests/browser'))
    .filter(name=>/^pine-.*\.cjs$/.test(name)&&name!=='pine-workspace.cjs').map(name=>'tests/browser/'+name)
  const reportRoot = fileURLToPath(new URL('../',parityDirectory))
  const haltCaptures = [
    ...[1,2,3,4,5,6].flatMap(version=>['1D','1W'].map(frame=>'2330-'+frame+'-v'+version)),
    ...[5,6].flatMap(version=>['1D','1W'].map(frame=>'00662-'+frame+'-v'+version)),
    ...['2330','00662'].flatMap(symbol=>['1M','60','5'].map(frame=>symbol+'-'+frame+'-v6')),
  ]
  const gridCaptures = [
    ...[1,2,3,4,5,6].map(version=>'grid-2330-1D-v'+version), 'grid-2330-1W-v6','grid-2330-60-v6','grid-crossings-v6',
    'slippage-2330-1D-v5','slippage-2330-1D-v6','slippage-0050-1D-v6','slippage-6488-1D-v6',
  ]
  const symbolCaptures = [
    ...[1,2,3,4,5,6].map(version=>'symbols-2330-1D-v'+version), 'symbols-2330-1W-v6','symbols-0050-1D-v6',
    ...['1D','1W','60'].map(frame=>'prices-2330-'+frame+'-v6'), 'fills-0050-1D-v5','fills-0050-1D-v6',
  ]
  const shareCaptures = [
    ...[1,2,3,4,5,6].map(version=>'cross-1W-v'+version), 'cross-1D-v5','cross-1D-v6','cross-1M-v6','cross-60-v6','self-1D-v6',
  ]
  const selfActionCaptures = [
    '2330-1D-v6','3321-1D-v6','3321-60-v6','1529-1D-v6','1529-60-v6','8084-1D-v6','8084-60-v6',
    '8084-1D-v5','1529-1D-v5','3321-1D-v5','3321-1D-v5-bar-replay',
    ...['1529','8084','3321'].map(code=>code+'-1D-v6-history'),
  ]
  const capitalCaptures = ['2330','3321'].flatMap(symbol=>[
    ...['1D','1W','1M','30','60'].map(frame=>symbol+'-'+frame+'-v6'),symbol+'-1D-v5',
  ])
  const lowerTimeframeCaptures = ['1D','1','5','10','15','30','60'].flatMap(frame=>[
    '2330-'+frame+'-v5', ...['2330','3321','00662'].map(symbol=>symbol+'-'+frame+'-v6'),
  ])
  const numericForCaptures = [
    ...[2,3,4,5,6].map(version=>'2330-1D-v'+version),
    ...['15','60'].flatMap(frame=>[5,6].map(version=>'2330-'+frame+'-v'+version)),
    '2330-15-v6-state','2330-15-v6-stepna','2330-15-v6-fromna',
  ]
  const oscillatorVersions=[1,2,3,4,5,6], legacyOscillatorVersions=oscillatorVersions.slice(0,4)
  const oscillatorPrograms=[
    ...oscillatorVersions.flatMap(v=>['v'+v+'-osc','v'+v+'-osc-daily']),
    ...legacyOscillatorVersions.flatMap(v=>['v'+v+'-ratio','v'+v+'-bindings']),
    'v1-positional','v2-positional','v4-bindings-invalid','v5-guard','v6-guard',
  ]
  const oscillatorCaptures=[
    ...oscillatorVersions.flatMap(v=>['1M-v'+v+'-osc','1D-v'+v+'-osc']),
    ...legacyOscillatorVersions.flatMap(v=>['1M-v'+v+'-ratio','1D-v'+v+'-bindings']),
    '1D-v1-positional','1D-v2-positional','1D-v4-ratio',
  ]
  const bandPrograms=[
    ...[1,2,3,5,6].map(v=>'v'+v+'-bands-1D'),
    'v4-legacy-1D','v4-legacy-1M','v5-bands-1M','v6-bands-1M','v6-bands-15',
    ...[4,5,6].map(v=>'v'+v+'-cross-1D'),
    'v4-precision-1D','v6-precision-1D','v4-tuple-call-1D','v4-tuple-literal-1D',
    'v4-tuple-if','v4-tuple-if-series','v4-tuple-mixed',
  ]
  const bandCaptures=[
    ...[1,2,3,5,6].map(v=>'1D-v'+v+'-bands'),
    '1D-v4-legacy','1M-v4-legacy','1M-v5-bands','1M-v6-bands','1W-v6-bands','15-v6-bands',
    ...[4,5,6].map(v=>'1D-v'+v+'-cross'),
    '1D-v4-precision','1D-v6-precision','1W-v6-precision','1D-v4-tuple-call','1D-v4-tuple-literal',
  ]
  const directionCases=[
    ['2330','1M','sar',[1,2,3]], ['2330','1M','direction',[4,5,6]], ['2330','1D','direction',[5,6]],
    ['2330','1D','local',[4,6]], ['2330','15','direction',[6]],
    ['2330','15','argument-negative',[5]], ['2330','15','argument-zero',[6]], ['2330','15','argument-missing',[6]],
    ['3321','1W','uniflex',[6]], ['2330','1D','cross-stock',[5,6]], ['2330','1D','evolving',[6]],
    ['2330','1D','factor-scope',[4,6]], ['2330','1M','sar-scope',[4,6]], ['2330','15','flat',[6]],
    ['2330','1D','modulo',[1,2,3,4,5,6]], ['2330','1M','early-branch',[4,6]], ['2330','15','flat-after',[6]],
    ['2330','15','argument-initial-missing',[6]],
  ] as const
  const directionPrefix='pine-tv-taiwan-direction-20261125'
  const exitPrefix='pine-tv-taiwan-exits-20261125'
  const exitCases=[
    ...[1,2,3,4,5,6].flatMap(version=>['open','l1','arm','rearm'].map(mode=>`v${version}-${mode}`)),
    ...[4,5,6].flatMap(version=>['close','atclose','atverify'].map(mode=>`v${version}-${mode}`)),
    ...[1,4,5,6].map(version=>`v${version}-fill`), 'v1-l0', 'v6-l0',
  ]
  const minuteExitPrefix='pine-tv-taiwan-minute-exits-20261125'
  const minuteExitVersions=[1,2,3,4,5,6].flatMap(version=>['0-bar','1-fill'].map(mode=>`v${version}-1m-${mode}`))
  const minuteExitCases=[...minuteExitVersions,...['5','10','15','30','60'].map(frame=>`v6-${frame}m-close`),
    'v6-5m-close-prior-series','v6-10m-close-prior-series',...[1,2,3,4,5,6].map(version=>`v${version}-1m-tie`)]
  const taiwanCaptures=readdirSync(resolve(reportRoot,'testdata')).filter(name=>
    name==='pine-site-taiwan-zigzag-sampled-20261126.json.gz'||
    /^pine-tv-taiwan-(?:request-budget|nested-requests|nested-ltf|zigzag(?:-projections|-updates)?)-20261125(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-zigzag-(?:periods|inputs|revisions)-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name))
  const chartCaptures=readdirSync(resolve(reportRoot,'testdata')).filter(name=>
    /^pine-tv-tsmc-filing-shares-20261127(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-tsmc-filing-shares-20261127-(?:api|before|first-capture|previous)\.json$/.test(name)||
    /^pine-tv-taiwan-(?:chart-types|calendar-transitions|legacy-calendar-deltas|declared-main-period|nested-ticker)-20261127(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-(?:exchange-volume|price-arrows|trade-records)-20261127(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-trade-records-20261127-before.json'||
    /^pine-tv-taiwan-trade-values-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-equity-extremes-20261128(?:\.json|(?:-(?:fees|brackets))?-v6(?:\.pine|(?:-trades)?\.csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-equity-extremes-20261128-before.json.gz'||
    /^pine-tv-taiwan-equity-arithmetic-20261128(?:\.json|-(?:market|fees|brackets)-v6(?:\.pine|(?:-trades)?\.csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-equity-arithmetic-20261128-before.json.gz'||
    /^pine-tv-taiwan-margin-calls-20261128(?:\.json|-(?:next-open|close-fee|size-precision|trade-values)-v6(?:\.pine|(?:-trades)?\.csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-margin-calls-20261128-before.json.gz'||
    /^pine-tv-taiwan-issuer-equity-20261128(?:\.json|-v[56]\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-currency-codes-20261128(?:\.json|-v6\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-common-shares-20261128(?:\.json|-(?:[a-z-]+-)?v6\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-common-shares-20261128-(?:before|mapped|after|balances)\.json$/.test(name)||
    /^pine-tv-taiwan-(?:annual-shares|share-profiles|profile-capital)-20261129(?:\.json|\.pine|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-book-value-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-range-boxes-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-weekly-inputs-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-strokes-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz|png))$/.test(name)||
    /^pine-tv-taiwan-enum-inputs-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-enum-inputs-20261129-before.json.gz'||
    /^pine-tv-taiwan-active-inputs-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-footprint-rows-20261129(?:\.json|-grouped\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-resolution-units-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-history-buffers-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-momentum-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-regular-minutes-20261129(?:-[\w-]+)?\.(?:json|pine|csv\.gz)$/.test(name)||
    /^pine-tv-taiwan-minute-reconciliation-20261202(?:-[\w-]+)?\.(?:json|pine|csv\.gz)$/.test(name)||
    /^pine-tv-taiwan-script-names-20261202(?:-[\w.-]+)?\.(?:json|pine|csv\.gz)$/.test(name)||
    /^pine-tv-taiwan-table-cells-20261202(?:\.(?:pine|json)|-logs\.json\.gz|-[\w-]+\.png)$/.test(name)||
    /^pine-tv-taiwan-half-year-balances-20261202(?:\.(?:pine|json)|-exports\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-half-year-window-20261202(?:\.(?:pine|json)|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-half-year-components-20261203(?:\.(?:pine|json)|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-honhai-equity-accounts-20261203(?:\.(?:pine|json)|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-honhai-equity-window-20261203(?:\.(?:pine|json)|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-fh-source-calendar-20261203(?:\.json|-(?:year-end|source-dates)\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-filed-source-20261203(?:\.json|-(?:window|details|fields)\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-filed-source-context-20261203(?:\.json|-logs\.json\.gz)$/.test(name)||
      /^pine-tv-taiwan-quarterly-source-20261203(?:\.json|-(?:history|window)\.pine|-logs\.json\.gz)$/.test(name)||
      /^pine-site-taiwan-quarterly-source-20261203(?:\.json|-(?:api|before|regressions|filings|equity)\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-quarterly-precision-20261203(?:\.(?:json|pine)|-logs\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-quarterly-precision-20261203(?:\.json|-(?:before|history|regressions)\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-function-history-20261203(?:(?:-hourly)?(?:\.json|-logs\.json\.gz)|(?:-(?:sparse|overloads|branches|generic))?\.pine)$/.test(name)||
    name==='pine-site-taiwan-function-history-20261203-before.json.gz'||
    /^pine-tv-taiwan-method-dispatch-20261203(?:\.json|(?:-(?:builtins|collections))?\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-method-dispatch-20261203-(?:before|financial-regressions)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-collection-loops-20261203(?:\.json|-(?:values|sizes|aliases|reads|unused|observed)\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-collection-loops-20261203-(?:before|after)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-adjusted-weeks-20261203(?:\.json|\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-(?:closed-windows|trade-minutes|minute-request-depth)-20261203(?:\.json|\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-color-channels-20261203(?:\.json|\.pine|-logs\.json\.gz)$/.test(name)||
    /^pine-tv-taiwan-color-(?:rounding|alpha-bytes|operands)-20261203\.pine$/.test(name)||
    /^pine-site-taiwan-color-channels-20261203-(?:workspace(?:-before|-oca)?|financial-regressions)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-oca-fills-20261203(?:\.(?:pine|json)|-exports\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-oca-fills-20261203-workspace(?:-before)?\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-cross-market-fills-20261203(?:\.json|-exports\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-cross-market-fills-20261203-(?:inputs|workspace)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-hourly-arrays-20261203(?:\.(?:pine|json)|-logs\.json\.gz)$/.test(name)||
    name==='pine-site-taiwan-hourly-arrays-20261203-workspace.json.gz'||
    /^pine-site-taiwan-(?:closed-windows|trade-minutes)-20261203-(?:inputs|workspace(?:-before)?|(?:closed|weeks)-workspace)\.json\.gz$/.test(name)||
    name==='pine-site-taiwan-closed-windows-20261203-financial-regressions.json.gz'||
    /^pine-site-taiwan-trade-minutes-20261203-(?:exchange\.json|momentum-sources\.json|(?:exchange(?:-without-evidence)?-api|momentum-api|previous-(?:volume|momentum)-report)\.json\.gz)$/.test(name)||
    name==='pine-official-taiwan-equity-followup-20261202.json.gz'||
    /^pine-site-taiwan-adjusted-weeks-2026120[38]-(?:inputs|workspace|before|after|financial-regressions)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-week-replay-20261203(?:\.json|-logs\.json\.gz)$/.test(name)||
    name==='pine-tv-taiwan-request-bounds-20261203.pine'||
    /^pine-site-taiwan-week-replay-2026120[38](?:\.json|-(?:after|workspace)\.json|-financial-regressions\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-filed-source-20261203(?:\.json|-(?:before|quarter|regressions|series-before)\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-fh-source-calendar-20261203(?:\.json|-(?:api|default|before)\.json\.gz)$/.test(name)||
    /^pine-twse-taiwan-fh-sessions-20261203(?:\.json|-raw\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-honhai-equity-accounts-20261203(?:\.json|-(?:api|balances|regressions|book)\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-half-year-balances-20261202(?:\.json|-(?:api|before|inputs|markets|balances|ratios|regressions|as-filed|tax-basis)\.json\.gz)$/.test(name)||
    name==='pine-twse-taiwan-half-year-filings-20261202.json'||
    name==='pine-twse-honhai-comparatives-20261203.json'||
    name==='pine-twse-honhai-half-year-tax-notes-20261203.json'||
    name==='pine-twse-honhai-convertible-bond-20261203.json'||
    /^pine-site-taiwan-table-cells-20261202-(?:(?:inputs|api|before)\.json\.gz|(?:canvas2d|webgl2)-otc-(?:setters|direct|overwrite|clear)\.png)$/.test(name)||
    /^pine-tv-taiwan-table-row-metrics-20261202(?:\.(?:pine|json)|-logs\.json\.gz|-[\w-]+\.png)$/.test(name)||
    /^pine-tv-taiwan-table-indices-20261202(?:\.json|-(?:observations|logs)\.json\.gz|-[\w-]+\.png)$/.test(name)||
    /^pine-site-taiwan-table-indices-20261202-(?:(?:before|named-before)\.json\.gz|(?:canvas2d|webgl2)-[\w-]+\.png)$/.test(name)||
    /^pine-tv-taiwan-table-borders-20261202(?:\.pine|-logs\.csv\.gz|-[\w-]+\.png)$/.test(name)||
    /^pine-site-taiwan-table-row-metrics-20261202-(?:before\.json\.gz|(?:canvas2d|webgl2)-6488-1-[\w-]+\.png)$/.test(name)||
    name==='pine-site-taiwan-script-name-calendars-20261202.json.gz'||name==='pine-site-taiwan-script-names-20261202-before.json.gz'||
    /^pine-site-taiwan-minute-reconciliation-20261202(?:-exchange)?\.json$/.test(name)||
    /^pine-site-taiwan-minute-reconciliation-20261202-(?:inputs|(?:exchange-)?(?:without-evidence-)?api|before-exchange)\.json\.gz$/.test(name)||
    name==='pine-site-taiwan-regular-minutes-20261129-coverage.json'||
    /^pine-tv-taiwan-momentum-probes-20261129(?:\.json|-[\w-]+\.csv\.gz)$/.test(name)||
    name==='pine-tv-taiwan-momentum-compiler-20261129.json'||
    /^pine-site-taiwan-momentum-20261129-(?:minute-sources\.json|(?:before|minutes|api)\.json\.gz)$/.test(name)||
    name==='pine-site-taiwan-history-buffers-20261129-before.json.gz'||
    /^pine-tv-taiwan-fiscal-growth-20261129(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-fiscal-growth-20261129-(?:(?:inputs|before|after|native-operands|before-replay|regression-inputs|regression-responses)\.json\.gz|regressions\.json)$/.test(name)||
    name==='pine-site-taiwan-resolution-units-20261129-before.json.gz'||name==='pine-official-twse-2317-resolution-units-20250411.json.gz'||
    /^pine-site-taiwan-footprint-rows-20261129-(?:tape\.json|before\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-active-inputs-20261129-(?:legend-)?before\.json\.gz$/.test(name)||
    /^pine-site-taiwan-strokes-20261129-(?:before\.json\.gz|(?:before|after)-(?:webgl2|canvas2d)\.png)$/.test(name)||
    name==='pine-site-taiwan-range-boxes-20261129-before.json.gz'||
    /^pine-tv-taiwan-change-history-20261129(?:\.json|\.pine|-[\w-]+\.csv\.gz)$/.test(name)||
    name==='pine-site-taiwan-change-history-20261129-before.json.gz'||
    /^pine-site-taiwan-book-value-20261129(?:\.json|-balances\.json|-(?:before|after|regressions)\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-profile-capital-20261129-(?:inputs\.json|market\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-(?:annual-shares-20261129-(?:before|after)|share-profiles-20261129-(?:market|events))\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-balance-sheets-20261128(?:\.json|-(?:timing|components-(?:2330|2317|6488)|(?:2330|2317|6488|0050)-(?:fq|fh|fy)(?:-history)?)\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-balance-sheets-20261128-(?:inputs|before|previous|after|components-(?:before|after))\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-balance-ratios-20261128(?:\.json|(?:-(?:strict|invalid))?\.pine|-[\w-]+\.csv\.gz)$/.test(name)||
    /^pine-site-taiwan-balance-ratios-20261128-(?:before|after)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-financial-precision-20261128(?:\.json|(?:-contexts|-inventory)?\.pine|-[\w-]+\.csv\.gz)$/.test(name)||
    /^pine-site-taiwan-financial-precision-20261128-(?:before|prior-ratios|prior-manifest|api|balances|components)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-equity-ticker-options-20261128(?:\.json|-[\w-]+\.(?:pine|json|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-equity-ticker-options-20261128-(?:before|chart-as-peer|prices)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-profit-margins-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-profit-margins-20261128-(?:inputs|before|after|before-replay|prior-manifest)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-revenue-costs-20261128(?:\.json|\.pine|-[\w-]+\.csv\.gz)$/.test(name)||
    /^pine-site-taiwan-revenue-costs-20261128-(?:inputs|before|after|before-replay)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-chart-endpoints-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-chart-endpoints-20261128-before.json.gz'||
    /^pine-tv-taiwan-timestamps-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-timestamps-20261128-before.json.gz'||
    /^pine-tv-taiwan-polylines-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz|png))$/.test(name)||
    name==='pine-site-taiwan-polylines-20261128-before.json.gz'||
    name==='pine-site-taiwan-polylines-20261128-before-collection.json.gz'||
    /^pine-tv-taiwan-polyline-(?:collection|allocation)-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-polyline-(?:collection|allocation)-20261128-before\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-display-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz|png))$/.test(name)||
    name==='pine-site-taiwan-display-20261128-before.json.gz'||
    /^pine-tv-taiwan-minute-(?:constituents|bindings)-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-(?:signed-volume|nested-history)-20261128(?:\.(?:json|pine)|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-(?:signed-volume|nested-history)-20261128-before\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-(?:signed-volume-repeat|tuple-controls)-20261129(?:\.(?:json|pine)|-[\w-]+\.csv\.gz)$/.test(name)||
    /^pine-site-taiwan-(?:signed-volume|nested-history|tuple-controls)-20261129-before\.json\.gz$/.test(name)||
    /^pine-site-taiwan-volume-watchdog-(?:20261129|20261202|20261203)\.json$/.test(name)||
    /^pine-site-taiwan-minute-constituents-20261128-(?:before|peer-api|peer-minutes)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-drawing-arrays-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-volume-indicators-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-calculation-modes-20261128(?:(?:-library)?\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-calculation-modes-20261128-(?:before|library-before|prices)\.json\.gz$/.test(name)||
    /^pine-site-taiwan-volume-indicators-20261128-(?:api|minutes|prices|before)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-account-currency-20261128(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-account-currency-20261128(?:\.json|-before\.json\.gz)$/.test(name)||
    /^pine-site-taiwan-drawing-arrays-20261128-(?:api|minutes)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-holder-profiles-20261128(?:\.json|-v6\.pine|-(?:2330|5425)-1D\.csv\.gz)$/.test(name)||
    /^pine-site-taiwan-holder-profiles-20261128-(?:before|after)\.json\.gz$/.test(name)||
    name==='pine-site-taiwan-holder-register-20261128.json'||name==='pine-twse-0050-volume-20251121.json.gz'||
    name==='pine-site-taiwan-issuer-equity-20261128.json.gz'||
    name==='pine-site-taiwan-trade-values-20261128-before.json'||
    /^pine-site-taiwan-exchange-volume-20261127(?:-before-adjustment|-splits)?\.json\.gz$/.test(name)||
    name==='pine-official-tpex-5274-202206.json.gz'||
    ['pine-official-taiwan-block-day-20261127.json.gz','pine-official-taiwan-block-day-20261202.json.gz',
      'pine-site-taiwan-exchange-block-days-20261127.json.gz','pine-site-taiwan-exchange-block-days-20261202.json.gz'].includes(name)||
    name==='pine-site-taiwan-nested-ticker-20261127-before.json'||
    name==='pine-site-taiwan-nested-ticker-20261127-close.json'||
    name==='pine-site-taiwan-declared-main-period-20261127-before.json'||
    name==='pine-site-taiwan-legacy-calendar-deltas-20261127-before.json'||
    name==='pine-site-taiwan-chart-types-20261127-before.json'||
    name==='pine-site-taiwan-drawing-constants-20261127-before.json.gz'||
    name==='pine-site-taiwan-stochastic-20261127-before.json.gz'||
    name==='pine-site-taiwan-field-selectors-20261127-before.json.gz'||
    name==='pine-site-taiwan-weekly-merge-inputs-20261127-before.json.gz'||
    name==='pine-site-taiwan-price-math-20261127-before.json.gz'||
    name==='pine-site-taiwan-strategy-constants-20261127-before.json.gz'||
    name==='pine-site-taiwan-mixed-oca-20261127-before.json.gz'||
    name==='pine-site-taiwan-volume-format-20261127-before.json.gz'||
    name==='pine-site-taiwan-format-constants-20261127-before.json.gz'||
    name==='pine-site-taiwan-trix-20261127-before.json.gz'||
    name==='pine-site-taiwan-plot-styles-20261127-before.json.gz'||
    name==='pine-site-taiwan-candle-paths-20261127-before.json.gz'||
    /^pine-tv-taiwan-candle-paths-20261127(?:\.json|-[\w-]+\.(?:png|pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-plot-styles-20261127(?:\.json|-(?:(?:unavailable|paths)-)?v[1-6]\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-trix-20261127(?:\.json|-(?:lookup-|components-|seed-)?v[1-6]\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-tv-taiwan-weekly-merge-inputs-20261127-defaults.json'||
    name==='pine-site-taiwan-window-momentum-20261127-weighted-before.json.gz'||
    name==='pine-site-taiwan-signal-markers-20261127-before.json.gz'||name==='pine-site-taiwan-stock-sizes-20261127-before.json.gz'||
    /^pine-tv-taiwan-(?:signal-markers|marker-glyphs|stock-sizes|drawing-constants)-20261127(?:\.json|-[\w-]+\.(?:csv\.gz|pine|png))$/.test(name)||
    /^pine-site-taiwan-(?:volume-pressure|window-momentum)-20261127-before\.json\.gz$/.test(name)||
    name==='pine-tv-taiwan-stochastic-20261127-inputs.json'||
    name==='pine-site-taiwan-etf-volume-20261127-api.json'||name==='pine-official-twse-00981a-volume-20261127.json.gz'||
    /^pine-(?:site-taiwan-issuer-profiles-20261127(?:-before)?\.json|tv-taiwan-issuer-profiles-20261127(?:\.json|-(?:profile|candles)-v6\.pine|-(?:profile|candles|chart)\.csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-(?:volume-pressure|window-momentum|stochastic|weekly-benchmark|twenty-week|etf-volume|field-selectors|weekly-merge-inputs|price-math|strategy-constants|mixed-oca|volume-format|format-constants|quote-strings)-20261127(?:\.json|-[\w-]+\.(?:csv\.gz|pine))$/.test(name)||
    /^pine-site-taiwan-strategy-(?:account|fees|sizing|positions)-20261127-before\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-strategy-(?:account|fees|sizing|positions)-20261127(?:\.json|-[\w-]+\.(?:csv\.gz|pine))$/.test(name)||
    /^pine-site-taiwan-assignments-20261127(?:-typed)?-before\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-assignments-20261127(?:(?:-typed|-legacy-strings)?\.json|-[\w-]+\.(?:csv\.gz|pine))$/.test(name)||
    name==='pine-site-taiwan-hour-grid-20261127-coverage.json'||
    /^pine-site-taiwan-hour-grid-20261127(?:-before)?\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-hour-grid-20261127(?:\.json|-[\w-]+\.(?:csv\.gz|pine))$/.test(name)||
    name==='pine-site-taiwan-pivot-levels-20261126-before.json.gz'||/^pine-tv-taiwan-pivot-levels-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-panel-constants-20261126-before.json'||
    name==='pine-site-taiwan-cross-ranges-20261127-before.json.gz'||
    name==='pine-site-taiwan-session-flags-20261127-before.json.gz'||
    /^pine-tv-taiwan-session-flags-20261127(?:\.json|-[A-Za-z0-9_-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-cross-ranges-20261127(?:\.json|-(?:daily|weekly|typed|zero|missing|negative)-v[1-6]\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-panel-constants-20261126(?:\.json|-(?:[A-Za-z]+-)?v[1-6]\.(?:pine|csv\.gz|png))$/.test(name)||
    ['pine-site-taiwan-legacy-merge-options-20261126-before.json.gz','pine-tv-taiwan-legacy-merge-options-20261126.json',
      'pine-tv-taiwan-legacy-merge-options-20261126-v3.csv.gz'].includes(name)||
    (name==='pine-site-taiwan-quartiles-20261126-before.json'||/^pine-tv-taiwan-quartiles-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name))||
    /^pine-tv-taiwan-(?:(?:renko|synthetic-intrabars|atr-windows|request-count|series-windows|hour-data|missing-series|risk|legacy-risk|arrays|collections|vwap|volume-periods|inputs)-20261125|(?:declaration|bar-states|function-history|scope-history|weighted-indicators|drawings|runtime-locations|tables|plot-budget|legacy-colors|strings)-20261126)(?:\.json|-.+\.(?:pine|(?:csv|txt)\.gz))$/.test(name)||
    /^pine-tv-taiwan-tables-20261126-[\w-]+\.png$/.test(name)||
    /^pine-tv-taiwan-intrabar-objects-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-live-intrabars-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-live-intrabars-20261126-[\w-]+\.(?:json|ndjson\.gz)$/.test(name)||
    /^pine-tv-taiwan-color-(?:series|calls)-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-color-(?:series|calls)-20261126-before\.json$/.test(name)||
    /^pine-tv-taiwan-format-types-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-format-types-20261126-before.json'||
    /^pine-tv-taiwan-iteration-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-iteration-20261126-before.json'||
    /^pine-tv-taiwan-loop-data-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-source-lines-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-source-lines-20261126-before.json'||
    /^pine-tv-taiwan-legacy-type-checks-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-legacy-type-checks-20261126-before.json'||
    /^pine-tv-taiwan-legacy-ranks-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-legacy-ranks-20261126-before.json'||
    /^pine-tv-taiwan-ticker-inherit-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-ticker-inherit-20261126-before.json'||
    /^pine-tv-taiwan-ticker-stock-options-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-ticker-stock-options-20261126-before.json'||
    /^pine-tv-taiwan-clock-boundaries-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-tv-taiwan-clock-boundaries-20261126-composition.json'||
    name==='pine-site-taiwan-clock-composition-20261126-before.json'||
    /^pine-tv-taiwan-price-sources-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-currency-literals-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-currency-literals-20261126-before.json'||
    /^pine-tv-taiwan-dollar-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-dollar-20261126-before.json'||
    /^pine-tv-taiwan-weekdays-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-volume-history-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-taiwan-dividend-history-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-dividend-history-volume-api-20261126.json'||
    name==='pine-site-taiwan-dividend-history-20261126-before.json.gz'||
    name==='pine-site-taiwan-dividend-history-through-20261126-before.json.gz'||
    name==='pine-site-taiwan-dividend-history-20261123-to-26-api.json'||
    name==='pine-site-taiwan-dividend-history-20261123-to-26-db.json'||
    name==='pine-site-taiwan-dividend-history-events-through-20261126.json.gz'||
    name==='pine-official-twse-block-history-202108-202111.json.gz'||
    name==='pine-official-twse-block-history-20261126.json.gz'||
    /^pine-tv-taiwan-(?:timeframe-flags|true-range)-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-true-range-20261126-(?:before|minutes|etf)\.json\.gz$/.test(name)||
    /^pine-tv-taiwan-named-palette-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-site-taiwan-timeframe-flags-20261126-(?:before|recent)\.json\.gz$/.test(name)||
    name==='pine-site-taiwan-volume-history-20261126-prices.json.gz'||
    name==='pine-site-taiwan-volume-history-20261126-peer.json'||
    name==='pine-site-taiwan-weekdays-20261126-before.json.gz'||
    /^pine-tv-taiwan-peer-calendar-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    name==='pine-site-taiwan-peer-calendar-20261126-before.json.gz'||
    /^pine-tv-taiwan-peer-prices-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name)||
    /^pine-tv-tsmc-fiscal-periods-20261126(?:\.json|-[\w-]+\.(?:pine|csv\.gz))$/.test(name))
  const replayInputs=['pine-binance-btcusdt-oct19-warmup.csv','pine-corpus-hashrate.json','pine-tv-corporate-events.pine',
    ...chartCaptures,'pine-site-taiwan-hour-data-20261125.json.gz','pine-site-tsmc-fiscal-periods-20261126.json',
    'pine-tv-taiwan-legacy-params-20261125.json','pine-tv-taiwan-legacy-params-20261125-data-window.json.gz',
    ...[1,2,3,4].map(version=>'pine-tv-taiwan-legacy-params-20261125-v'+version+'.pine'),
    'pine-tv-taiwan-request-expressions-20261125.json','pine-tv-taiwan-request-expressions-20261125-data-window.json.gz',
    ...['v1','v2','v3','v4','v5','v6','v4-stateful','v2-mutable','v3-mutable','v4-mutable']
      .map(id=>'pine-tv-taiwan-request-expressions-20261125-'+id+'.pine'),
    ...readdirSync(resolve(reportRoot,'testdata')).filter(name=>
      /^pine-tv-taiwan-nested-(?:expressions-20261125|(?:arguments|merges)-20261126)(?:\.json|-[\w-]+\.(?:pine|(?:json|csv)\.gz))$/.test(name)),
    'pine-tv-taiwan-calculated-bars-20261124.json','pine-tv-taiwan-calculated-bars-20261124-raw-6488-1d.csv.gz',
    'pine-site-taiwan-volume-periods-20261125.json.gz','pine-tv-taiwan-weekly-monthly-20261124.json',
    'pine-tv-taiwan-weekly-monthly-20261124-warmup-v6.pine',
    ...['2330-1w','2330-1m','6488-1m'].map(id=>'pine-tv-taiwan-weekly-monthly-20261124-'+id+'-v6.csv.gz'),
    'pine-tv-taiwan-trend-events-20261125.json','pine-site-taiwan-trend-events-20261124.json.gz',
    ...['v1','v2','v3','v4','v5','v6','v3-bool-source','v4-bool-source'].map(id=>'pine-tv-taiwan-trend-events-20261125-'+id+'.pine'),
    ...[...[1,2,3,4,5,6].map(v=>'1M-v'+v), '1D-v4','1D-v5',...['1D','1W','1','5','10','15','30','60'].map(frame=>frame+'-v6')]
      .map(id=>'pine-tv-taiwan-trend-events-20261125-2330-'+id+'.csv.gz'),
    'pine-tv-taiwan-plot-offset-20261125.json','pine-site-taiwan-plot-offset-20261124.json',
    ...['v1','v2','v3','v4','v5','v6','v1-series-blank','v2-series','v3-series','v4-series','v5-series','v6-series','v4-weekly','v6-future']
      .map(id=>'pine-tv-taiwan-plot-offset-20261125-'+id+'.pine'),
    ...[...[1,2,3,4,5,6].map(v=>'1D-v'+v),'1D-v4-weekly','1D-v4-series','1D-v5-series',
      ...['1W','1M','1','5','10','15','30','60'].map(frame=>frame+'-v6')]
      .map(id=>'pine-tv-taiwan-plot-offset-20261125-2330-'+id+'.csv.gz'),
    'pine-tv-taiwan-oscillators-20261125.json',
    ...oscillatorPrograms.map(id=>'pine-tv-taiwan-oscillators-20261125-'+id+'.pine'),
    ...oscillatorCaptures.map(id=>'pine-tv-taiwan-oscillators-20261125-2330-'+id+'.csv.gz'),
    'pine-tv-taiwan-bands-20261125.json',
    ...bandPrograms.map(id=>'pine-tv-taiwan-bands-20261125-'+id+'.pine'),
    ...bandCaptures.map(id=>'pine-tv-taiwan-bands-20261125-2330-'+id+'.csv.gz'),
    directionPrefix+'.json','pine-site-taiwan-direction-20261124-15.json',
    ...directionCases.flatMap(([ticker,frame,kind,versions])=>versions.flatMap(version=>[
      `${directionPrefix}-v${version}-${kind}-${frame}.pine`,`${directionPrefix}-${ticker}-${frame}-v${version}-${kind}.csv.gz`,
    ])),
    ...['v4-invalid-zero-1M','v6-invalid-length-15','v6-invalid-initial-zero-15','v5-invalid-initial-negative-15']
      .map(id=>directionPrefix+'-'+id+'.pine'),
    exitPrefix+'.json',
    ...exitCases.flatMap(id=>[`${exitPrefix}-${id}.pine`,`${exitPrefix}-${id}-chart.csv.gz`,`${exitPrefix}-${id}-trades.csv.gz`]),
    minuteExitPrefix+'.json', minuteExitPrefix+'-v3-1m-time-close-diagnostic.pine',
    ...minuteExitCases.flatMap(id=>[`${minuteExitPrefix}-${id}.pine`,`${minuteExitPrefix}-${id}-chart.csv.gz`,`${minuteExitPrefix}-${id}-trades.csv.gz`]),
    ...minuteExitVersions.flatMap(id=>['chart','trades'].map(type=>`${minuteExitPrefix}-${id}-initial-window-${type}.csv.gz`)),
    ...taiwanCaptures,
    'pine-tv-taiwan-ttm-20261124.json','pine-tv-taiwan-ttm-20261124.pine','pine-site-tsmc-ttm-20261124.json',
    'pine-site-tsmc-financial-eps-20261124.json',
    ...['day','hour','week','month'].map(id=>'pine-tv-taiwan-ttm-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-financial-components-20261125.json','pine-tv-taiwan-financial-components-20261125.pine',
    'pine-site-tsmc-financial-components-20261125.json',
    ...['2330-1D','6488-1D','6488-1W','6488-1M'].map(id=>'pine-tv-taiwan-financial-components-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-financial-filings-20261125.json','pine-site-taiwan-financial-filings-20261125.json',
    ...[4,5,6].map(v=>'pine-tv-taiwan-financial-filings-20261125-v'+v+'.pine'),
    ...['2330-1D-v6','2330-60-v6','6488-1D-v4','6488-1D-v5','6488-1D-v6','6488-1W-v6','6488-1M-v6']
      .map(id=>'pine-tv-taiwan-financial-filings-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-eps-components-20261125.json',
    ...[4,5,6].map(v=>'pine-tv-taiwan-eps-components-20261125-v'+v+'.pine'),
    ...['2330-1D-v6','2330-60-v6','6488-60-v6','6488-1D-v4','6488-1D-v5','6488-1D-v6','6488-1W-v6','6488-1M-v6']
      .map(id=>'pine-tv-taiwan-eps-components-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-share-basis-20261125.json','pine-site-taiwan-share-basis-20261125.json',
    ...[4,5,6].map(v=>'pine-tv-taiwan-share-basis-20261125-v'+v+'.pine'),
    ...['2330-1D-v4','2330-1D-v6','2330-60-v6','6488-1D-v4','6488-1D-v5',
      ...['1D','1W','1M','1','5','10','15','30','60'].map(frame=>'6488-'+frame+'-v6')]
      .map(id=>'pine-tv-taiwan-share-basis-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-gwc-costs-20261125.json','pine-site-taiwan-gwc-costs-20261125.json',
    ...[4,5,6].map(v=>'pine-tv-taiwan-gwc-costs-20261125-v'+v+'.pine'),
    ...['2330-1D-v6','2330-60-v6','6488-1D-v4','6488-1D-v5', ...['1D','1W','1M','1','5','10','15','30','60']
      .map(frame=>'6488-'+frame+'-v6')].map(id=>'pine-tv-taiwan-gwc-costs-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-financial-eps-20261124.json',
    ...['d-v4','d-v5','d-v6','w-v6','m-v6','1-v6','5-v6','10-v6','15-v6','30-v6','60-v6'].flatMap(id=>
      ['.pine','.csv.gz'].map(ext=>'pine-tv-taiwan-financial-eps-20261124-'+id+ext)),
    'pine-tv-taiwan-calendar-multiples-20261124.json','pine-site-calendar-multiples-20261124.json',
    ...[1,2,3,4,5,6].map(v=>'pine-tv-taiwan-calendar-multiples-20261124-v'+v+'.pine'),
    ...['2330-day-v1','2330-day-v2','2330-day-v3','2330-day-v4','2330-day-v5','2330-day-v6','6488-day-v6','2330-hour-v6']
      .map(id=>'pine-tv-taiwan-calendar-multiples-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-ticker-context-20261124.json','pine-site-taiwan-ticker-context-20261124.json.gz',
    ...[1,2,3,4,5,6].map(v=>'pine-tv-taiwan-ticker-context-20261124-v'+v+'.pine'),
    ...['0050-day-v1','0050-day-v2','0050-day-v3','0050-day-v4','0050-day-v5','0050-day-dividends-v5',
      '2330-day-v6','0050-day-v6','0050-week-v6','0050-hour-v6','0050-month-v6']
      .map(id=>'pine-tv-taiwan-ticker-context-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-corporate-calendar-20261124.json','pine-site-taiwan-corporate-calendar-20261124.json.gz',
    'pine-tv-taiwan-dividend-precision-20261126.json','pine-tv-taiwan-dividend-precision-20261126-1D.csv.gz',
    'pine-site-taiwan-dividend-precision-api-20261126.json',...[4,5,6].map(v=>'pine-tv-taiwan-dividend-precision-20261126-v'+v+'.pine'),
    ...[4,5,6].map(v=>'pine-tv-taiwan-corporate-calendar-20261124-v'+v+'.pine'),
    ...['v4-1D','v4-1W','v4-1M','v4-5','v5-1D','v5-1W','v5-1M',
      'v6-1D','v6-1W','v6-1M','v6-1','v6-5','v6-10','v6-15','v6-30','v6-60']
      .map(id=>'pine-tv-taiwan-corporate-calendar-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-halts-20261124.json','pine-site-taiwan-halts-20261124.json.gz',
    ...[1,2,3,4,5,6].map(v=>'pine-tv-taiwan-halts-20261124-v'+v+'.pine'),
    ...haltCaptures.map(id=>'pine-tv-taiwan-halts-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-price-grid-20261124.json','pine-site-taiwan-price-grid-20261124.json.gz',
    ...['v1','v2','v3','v4','v5','v6','crossings','strategy-v5','strategy-v6']
      .map(id=>'pine-tv-taiwan-price-grid-20261124-'+id+'.pine'),
    ...gridCaptures.map(id=>'pine-tv-taiwan-price-grid-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-symbols-20261124.json','pine-twse-isin-20261124.json','pine-site-taiwan-5904-stock-dividend-20261124.json',
    ...['v1','v2','v3','v4','v5','v6','basis','fill5','fill6','invalid3','invalid5']
      .map(id=>'pine-tv-taiwan-symbols-20261124-'+id+'.pine'),
    ...symbolCaptures.map(id=>'pine-tv-taiwan-symbols-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-share-actions-20261124.json','pine-site-taiwan-share-actions-20261124.json.gz',
    ...[1,2,3,4,5,6].map(v=>'pine-tv-taiwan-share-actions-20261124-v'+v+'.pine'),
    ...shareCaptures.map(id=>'pine-tv-taiwan-share-actions-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-rights-terms-20261124.json','pine-site-taiwan-rights-terms-20261124.json.gz',
    'pine-official-taiwan-actions-20261124.json.gz',
    ...[5,6].map(v=>'pine-tv-taiwan-rights-terms-20261124-v'+v+'.pine'),
    ...['1D-v6','60-v6','1W-v6','1M-v6','1D-v5'].map(id=>'pine-tv-taiwan-rights-terms-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-self-actions-20261124.json','pine-site-taiwan-self-actions-20261124.json.gz',
    'pine-official-taiwan-action-revisions-20261124.json.gz',
    ...['v5','v6','history-v6'].map(v=>'pine-tv-taiwan-self-actions-20261124-'+v+'.pine'),
    ...selfActionCaptures.map(id=>'pine-tv-taiwan-self-actions-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-3321-capital-20261124.json','pine-site-taiwan-3321-capital-20261124.json',
    'pine-site-taiwan-3321-adjusted-20261124.json','pine-official-taiwan-3321-capital-20261124.json.gz',
    ...['v5','v6','anchors-v6'].map(id=>'pine-tv-taiwan-3321-capital-20261124-'+id+'.pine'),
    ...[...capitalCaptures,'anchors-3321-30-v6'].map(id=>'pine-tv-taiwan-3321-capital-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-3321-split-history-20261124-v6.pine',
    ...['2330','3321'].map(symbol=>'pine-tv-taiwan-3321-split-history-20261124-'+symbol+'-1D-v6.csv.gz'),
    'pine-tv-taiwan-lower-timeframes-20261124.json','pine-site-taiwan-lower-timeframes-20261124.json.gz',
    'pine-tv-taiwan-lower-timeframes-20261124-direct-minute-v6.json',
    ...['v5','v6','v5-long','v5-branch','v6-unbounded','direct-minute-v6'].map(id=>'pine-tv-taiwan-lower-timeframes-20261124-'+id+'.pine'),
    ...[...lowerTimeframeCaptures,'direct-minute-v6'].map(id=>'pine-tv-taiwan-lower-timeframes-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-period-intrabars-20261125.json','pine-site-taiwan-period-volume-20261125.json',
    ...[5,6].flatMap(v=>[
      'pine-tv-taiwan-period-intrabars-20261125-v'+v+'.pine',
      'pine-tv-taiwan-closing-executions-20261125-v'+v+'.pine',
      ...['1W','1M'].map(frame=>'pine-tv-taiwan-period-intrabars-20261125-2330-'+frame+'-v'+v+'.csv.gz'),
    ]),
    'pine-tv-library-TradingView-RelativeValue-4.pine','pine-tv-taiwan-library-20261124.json',
    'pine-tv-taiwan-timeframe-seconds-20261127.json',
    'pine-tv-taiwan-timeframe-arguments-20261127.json','pine-site-taiwan-timeframe-arguments-20261127-before.json',
    ...[5,6].flatMap(v=>['mixed','periods','wide'].flatMap(id=>['.csv.gz','.pine'].map(ext=>'pine-tv-taiwan-timeframe-arguments-20261127-'+id+'-v'+v+ext))),
    ...[5,6].flatMap(v=>['invalid','missing','omitted'].map(id=>'pine-tv-taiwan-timeframe-arguments-20261127-'+id+'-v'+v+'.pine')),
    ...['syntax','zero'].map(id=>'pine-tv-taiwan-timeframe-arguments-20261127-'+id+'-v6.pine'),
    ...[5,6].flatMap(v=>['.pine','.csv.gz'].map(ext=>'pine-tv-taiwan-timeframe-seconds-20261127-v'+v+ext)),
    'pine-tv-library-TradingView-ta-14.pine','pine-tv-taiwan-relative-v3-20261127.json',
    'pine-site-taiwan-ta14-20261127-before.json',
    'pine-tv-taiwan-legend-na-20261127.json',
    ...['v6','zero','precision'].flatMap(id=>['.pine','.csv.gz'].map(suffix=>'pine-tv-taiwan-legend-na-20261127-'+id+suffix)),
    ...['.pine','.json','.csv.gz'].map(suffix=>'pine-tv-taiwan-ta14-readout-20261127'+suffix),
    'pine-tv-taiwan-relative-v3-20261127-v6-first-reset.pine',
    ...['v5','v6'].flatMap(version => ['.pine','-1D.csv.gz','-30.csv.gz'].map(suffix =>
      'pine-tv-taiwan-relative-v3-20261127-'+version+suffix)),
    'pine-tv-library-RelativeValue-3-source-lookup-20261125.json',
    'pine-tv-library-TradingView-ZigZag-9.pine',
    ...['relative-v5','relative-v6','ta14','search-v5','search-v6','bounds-v6']
      .map(id=>'pine-tv-taiwan-library-20261124-'+id+'.pine'),
    ...['ta-2330-60-v6','ta-2330-30-v6','ta-3321-30-v6','relative-3321-30-v5','relative-2330-30-v5',
      'relative-3321-30-v6','relative-2330-30-v6','relative-2330-1D-v6','search-2330-1D-v5','search-2330-1D-v6','bounds-2330-1D-v6']
      .map(id=>'pine-tv-taiwan-library-20261124-'+id+'.csv.gz'),
    'pine-tv-taiwan-for-20261125.json',
    ...['v2','v3','v4','v5','v6','v3-int','v2-negative','v3-negative','v4-negative',
      'v5-zero','v6-negative','v6-state','v6-stepna','v6-fromna'].map(id=>'pine-tv-taiwan-for-20261125-'+id+'.pine'),
    ...numericForCaptures.map(id=>'pine-tv-taiwan-for-20261125-'+id+'.csv.gz'),
    'pine-tv-taiwan-boolean-20261125.json',
    ...['v1','v2','v3','v4','v5','v6','default','merge-v5','merge-v6','values-v5','values-v6','merge-values-v6','branch-v6',
      'values-direct-v6','previous-v5','previous-v6','reject-na','reject-nz','reject-fix','reject-default','reject-and','reject-or',
      'reject-not','reject-ternary','reject-if'].map(id=>'pine-tv-taiwan-boolean-20261125-'+id+'.pine'),
    ...['1D-v1','1D-v2','1D-v3','1D-v4','1D-v5','1D-v6','1D-default','15-v5','15-v6','15-merge-v5','15-merge-v6',
      '1D-values-v5','1D-values-v6','15-merge-values-v6','1D-branch-v6','1D-values-direct-v6','1D-previous-v5','1D-previous-v6']
      .map(id=>'pine-tv-taiwan-boolean-20261125-2330-'+id+'.csv.gz'),
    'pine-tv-taiwan-conditional-limits-20261125.json',
    ...['daily','statement-v5','statement-v6','numeric-v5','numeric-v6','ascii-v5','ascii-v6','unicode-v5'].flatMap(id=>
      ['.pine','.csv.gz'].map(ext=>'pine-tv-taiwan-conditional-limits-20261125-'+id+ext)),
    ...['branch-v6','switch-v6','overflow-v5','overflow-v6','unicode-overflow-v5']
      .map(id=>'pine-tv-taiwan-conditional-limits-20261125-'+id+'.pine'),
    'pine-tv-taiwan-close-oca-20261125.json','pine-tv-taiwan-close-oca-20261125-history-v6.pine',
    ...['v5-0','v5-1','v6-0','v6-1','queue-v6-0','queue-v6-1','market-v6-close','market-v6-open','short-v6-0','short-v6-1']
      .flatMap(id=>['.pine','.csv.gz'].map(ext=>'pine-tv-taiwan-close-oca-20261125-'+id+ext)),
    'pine-tv-taiwan-stop-limit-20261125.json',
    ...[5,6].flatMap(version=>['close','open','1m'].flatMap(mode=>[0,1].flatMap(ticks=>
      ['.pine','.csv.gz'].map(ext=>'pine-tv-taiwan-stop-limit-20261125-v'+version+'-'+mode+'-'+ticks+ext)))),
    'pine-tv-taiwan-legacy-stop-limit-20261125.json',
    ...['default-open-1','v4-close-0','v4-close-1',...[1,2,3,4].flatMap(version=>
      ['open-0','open-1','fill-1'].map(mode=>'v'+version+'-'+mode))].flatMap(id=>
      ['.pine','-chart.csv.gz','-trades.csv.gz'].map(ext=>'pine-tv-taiwan-legacy-stop-limit-20261125-'+id+ext)),
    ...[1,2,3].map(version=>'pine-tv-taiwan-legacy-stop-limit-20261125-v'+version+'-close-unsupported.pine'),
    'pine-tv-request-arguments-20261123.json','pine-tv-palette-merge-20261123.json',
    'pine-tv-btcusdt-fx-20261124.json',...['clock5','clock6','constants5','constants6','replay5','replay6',
      'rates5','rates6','rates6-4h','rates6-day','security6'].map(id=>'pine-tv-btcusdt-fx-20261124-'+id+'.csv'),
    'pine-tv-economic-20261124.json',...['btc-v5','btc-v6','tw-day-v5','tw-day-v6','tw-hour-v5','tw-hour-v6',
      'identifiers-v5','identifiers-v6'].map(id=>'pine-tv-economic-20261124-'+id+'.csv.gz'),
    'pine-tv-policy-rates-iab-20261124.json',...['btc-day-v5','btc-day-v6','tw-hour-v5','tw-hour-v6']
      .map(id=>'pine-tv-policy-rates-iab-20261124-'+id+'.csv.gz'),
    'pine-tv-us-labor-iab-20261124.json',...['day-v5','day-v6','week-v5','week-v6']
      .map(id=>'pine-tv-us-labor-iab-20261124-'+id+'.csv.gz'),
    'pine-bls-alfred-20261124-CPIAUCNS.csv.gz','pine-bls-alfred-20261124-PAYEMS.csv.gz',
    'pine-tv-tw-monthly-iab-20261124.json',...['day-v5','day-v6','week-v5','week-v6']
      .map(id=>'pine-tv-tw-monthly-iab-20261124-'+id+'.csv.gz'),
    'pine-dgbas-tw-monthly-20261124.json.gz',
    'pine-tv-price-currency-20261124.json',...['v5','v6','same','fx','context'].map(id=>'pine-tv-price-currency-20261124-'+id+'.csv'),
    'pine-tv-calendar-merge-20261124.json',...['daily-v5','daily-v6','hourly-v5','hourly-v6','input-v6','currency-v5']
      .map(id=>'pine-tv-calendar-merge-20261124-'+id+'.csv'),
    'pine-tv-legacy-calendar-20261124.json',...['daily','hourly'].flatMap(frame=>
      ['implicit','v1','v2','v3','v4'].map(id=>'pine-tv-legacy-calendar-20261124-'+frame+'-'+id+'.csv')),
    'pine-tv-tsmc-cashflow-20261123.json','pine-tv-tsmc-cashflow-20261123.csv',
    'pine-tv-tsmc-fiscal-statements-20261124.json',...['day-v4','day-v5','day-v6','hour-v6','week-v6','month-v6',
      'minute-v6','cross-v6','crosshour-v6'].map(id=>'pine-tv-tsmc-fiscal-statements-20261124-'+id+'.csv'),
    'pine-tv-synthetic-charts-20261124.json',...['btc-core','btc-open','btc-renko','btc-percent','taiwan-v5','taiwan-open',
      'taiwan-hour','taiwan-v1','taiwan-v2','taiwan-v3','taiwan-v4'].map(id=>'pine-tv-synthetic-charts-20261124-'+id+'.csv'),
    'pine-tv-renko-modes-20261124.json',...['btc-v5','btc-v6','taiwan-v6'].map(id=>'pine-tv-renko-modes-20261124-'+id+'.csv.gz'),
    'pine-tv-price-sizes-20261124.json',...['btc','taiwan','cme','btc-v1','btc-v2','btc-v3','btc-v4','btc-v6','btc-close-v6','taiwan-v5','taiwan-v6']
      .map(id=>'pine-tv-price-sizes-20261124-'+id+'.csv.gz'),
    'pine-tv-renko-parameters-20261124.json',...['single-v6-initial','single-v6','single-v5','static-v6','dyn-v5','mixed-v6',
      'atr-confirmed-btc','fractional-v6','fractions-v4','fractions-v6','simple-fractions-v1','simple-fractions-v2',
      'simple-fractions-v3','simple-fractions-v5'].map(id=>'pine-tv-renko-parameters-20261124-'+id+'.csv.gz'),
    'pine-tv-legacy-request-budget-20261124.json',
    ...['v1-direct-40','v2-direct-40','v3-direct-40','v4-direct-40','v4-same-80','v4-dead-41','v4-alias-41','v4-merged-41','v4-deadinvalid-41']
      .map(id=>'pine-tv-legacy-request-budget-20261124-'+id+'.csv.gz'),
    'pine-tv-legacy-request-scopes-20261124.json',
    ...['v4-loop-index','v4-loop-limit','v4-mutations-40','v2-mutations-40','v3-mutations-40','v4-overwrite-40','v4-branch-40',
      'v4-unused-writes','v4-shared-wrapper','v4-else-if'].map(id=>'pine-tv-legacy-request-scopes-20261124-'+id+'.csv.gz'),
    'pine-tv-legacy-loop-transfers-20261124.json',
    ...['v4-global-values','v4-local-values','v4-start-offsets','v2-loop-return','v3-loop-return','v4-quota-values','v4-guard-values']
      .map(id=>'pine-tv-legacy-loop-transfers-20261124-'+id+'.csv.gz'),
    'pine-tv-legacy-request-extraction-20261124.json',...['compound','nested','branches']
      .map(id=>'pine-tv-legacy-request-extraction-20261124-v4-'+id+'.csv.gz'),
    'pine-tv-request-tuples-20261124.json',...['v4-daily-weekly','v5-inline','v6-inline','weekly-input']
      .map(id=>'pine-tv-request-tuples-20261124-'+id+'.csv.gz'),
    'pine-tv-legacy-semantics-20261123.json','pine-tv-legacy-semantics-20261123-v1.csv',
    'pine-tv-legacy-semantics-20261123-v2-v3.csv','pine-tv-legacy-semantics-20261123-v4.csv',
    'pine-tv-monthly-start-20261123.json','pine-tv-monthly-start-20261123-v1-v3.csv',
    'pine-tv-monthly-start-20261123-v4.csv','pine-tv-monthly-start-20261123-v5-v6.csv',
    'pine-tv-tsmc-numeric-20261124.json','pine-tv-tsmc-numeric-20261124-v1.csv','pine-tv-tsmc-numeric-20261124-v2.csv',
    'pine-tv-tsmc-numeric-20261124-v3.csv','pine-tv-tsmc-numeric-20261124-v4.csv','pine-tv-tsmc-numeric-20261124-v5.csv',
    'pine-tv-tsmc-numeric-20261124-v6.csv','pine-tv-tsmc-numeric-20261124-v5-random.csv','pine-tv-tsmc-numeric-20261124-v6-random.csv',
    'pine-tv-binance-numeric-limits-20261124.json','pine-tv-binance-numeric-limits-20261124-v1.csv',
    'pine-tv-binance-numeric-limits-20261124-v2.csv','pine-tv-binance-numeric-limits-20261124-v3.csv',
    'pine-tv-binance-numeric-limits-20261124-v4.csv','pine-tv-binance-numeric-limits-20261124-v5.csv',
    'pine-tv-binance-numeric-limits-20261124-v6.csv',
    'pine-tv-btcusdt-realtime-20261123.json','pine-tv-btcusdt-realtime-20261123-v5-live.csv','pine-tv-btcusdt-realtime-20261123-v5-reload.csv',
    'pine-tv-btcusdt-realtime-20261123-v6-live.csv','pine-tv-btcusdt-realtime-20261123-v6-reload.csv',
    'pine-tv-btcusdt-live-broker-20261123.json','pine-tv-btcusdt-live-broker-20261123-boundary.csv',
    'pine-tv-btcusdt-live-broker-20261123-v5-live.csv','pine-tv-btcusdt-live-broker-20261123-v5-reload.csv',
    'pine-tv-btcusdt-live-broker-20261123-v6-live.csv','pine-tv-btcusdt-live-broker-20261123-v6-reload.csv',
    'pine-tv-btcusdt-fill-recalc-20261123.json','pine-tv-btcusdt-fill-recalc-20261123-tape.csv',
    'pine-tv-btcusdt-fill-recalc-20261123-v5-close-live.csv','pine-tv-btcusdt-fill-recalc-20261123-v5-close-reload.csv',
    'pine-tv-btcusdt-fill-recalc-20261123-v5-next-live.csv','pine-tv-btcusdt-fill-recalc-20261123-v5-next-reload.csv',
    'pine-tv-btcusdt-fill-recalc-20261123-v6-live.csv','pine-tv-btcusdt-fill-recalc-20261123-v6-reload.csv',
    'pine-tv-btcusdt-historical-fills-20261123.json','pine-tv-btcusdt-historical-fills-20261123-boundaries.csv',
    'pine-tv-btcusdt-historical-fills-20261123-v5-close.csv','pine-tv-btcusdt-historical-fills-20261123-v5-next.csv',
    'pine-tv-btcusdt-historical-fills-20261123-v6-close.csv','pine-tv-btcusdt-historical-fills-20261123-v6-next.csv',
    'pine-tv-btcusdt-historical-fills-20261123-window-v5.csv','pine-tv-btcusdt-historical-fills-20261123-window-v6.csv',
    'pine-tv-btcusdt-historical-fills-20261123-attach-v6.csv',
    'pine-tv-company-events-20261123.json','pine-tv-company-events-20261123-v4-day.csv','pine-tv-company-events-20261123-v4-hour.csv',
    'pine-tv-company-events-20261123-v5-day.csv','pine-tv-company-events-20261123-v5-hour.csv',
    'pine-tv-company-events-20261123-v6-day.csv','pine-tv-company-events-20261123-v6-hour.csv',
    'pine-tv-tsmc-intraday-eps-20261123.json','pine-tv-tsmc-intraday-eps-20261123-15m.csv',
    'pine-tv-tsmc-intraday-eps-20261123-5m.csv','pine-tv-tsmc-intraday-eps-20261123-1m.csv',
    'pine-tv-tsmc-earnings-clock-20261124.json','pine-tv-tsmc-earnings-clock-20261124-continuous.csv',
    'pine-tv-tsmc-earnings-clock-20261124-exchange.csv',
    'pine-tv-session-clocks-20261123.json','pine-tv-session-clocks-20261123-v6-twse-60.csv','pine-tv-session-clocks-20261123-v6-twse-5.csv',
    'pine-tv-session-clocks-20261123-v5-twse-60.csv','pine-tv-session-clocks-20261123-v5-twse-5.csv','pine-tv-session-clocks-20261123-v5-binance-60.csv',
    'pine-tv-session-clocks-20261123-v4-binance-60.csv','pine-tv-session-clocks-20261123-v3-binance-60.csv',
    'pine-tv-session-clocks-20261123-v2-binance-60.csv','pine-tv-session-clocks-20261123-v1-binance-60.csv',
    'pine-tv-intrabars-20261123.json','pine-tv-intrabars-20261123-v6.csv','pine-tv-intrabars-20261123-v5.csv',
    'pine-tv-intrabars-20261123-v4.csv','pine-tv-intrabars-20261123-v3.csv','pine-tv-intrabars-20261123-v2.csv',
    'pine-tv-intrabars-20261123-v1.csv','pine-tv-intrabars-20261123-2m.csv','pine-tv-intrabars-20261123-3m.csv',
    'pine-tv-intrabar-gaps-20261123.json','pine-tv-intrabar-gaps-20261123-v6.csv','pine-tv-intrabar-gaps-20261123-v5.csv',
    'pine-tv-intrabar-gaps-20261123-v4.csv','pine-tv-intrabar-gaps-20261123-v3.csv','pine-tv-intrabar-gaps-20261123-v2.csv',
    'pine-tv-intrabar-gaps-20261123-v1.csv','pine-tv-intrabar-gaps-20261123-invalid-v6.csv','pine-tv-intrabar-gaps-20261123-invalid-v5.csv',
    'pine-tv-btcusdt-intrabar-live-20261123.json','pine-binance-intrabar-live-20261123.json',
    'pine-tv-btcusdt-intrabar-boundary-v5-20261123.json','pine-binance-btcusdt-intrabar-boundary-v5-20261123.json',
    'pine-tv-btcusdt-intrabar-boundary-v5-20261123-live.csv','pine-tv-btcusdt-intrabar-boundary-v5-20261123-reload.csv',
    'pine-tv-btcusdt-intrabar-boundary-v6-20261123.json','pine-binance-btcusdt-intrabar-boundary-v6-20261123.json',
    'pine-tv-btcusdt-intrabar-boundary-v6-20261123-live.csv','pine-tv-btcusdt-intrabar-boundary-v6-20261123-reload.csv',
    'pine-tv-btcusdt-secondary-broker-v6-20261124.json','pine-binance-btcusdt-secondary-broker-v6-20261124.json',
    'pine-tv-btcusdt-secondary-broker-v6-20261124-live.csv','pine-tv-btcusdt-secondary-broker-v6-20261124-reload.csv',
    'pine-tv-btcusdt-fill-callback-v6-20261124.json','pine-binance-btcusdt-fill-callback-v6-20261124.json',
    'pine-tv-btcusdt-fill-callback-v6-20261124.pine','pine-tv-btcusdt-fill-callback-v6-20261124-live.csv',
    'pine-tv-btcusdt-conditional-orders-20261124.json','pine-binance-btcusdt-conditional-orders-20261124.json',
    'pine-tv-btcusdt-conditional-orders-20261124-v5.pine','pine-tv-btcusdt-conditional-orders-20261124-v5.csv',
    'pine-tv-btcusdt-conditional-orders-20261124-v6.pine','pine-tv-btcusdt-conditional-orders-20261124-v6.csv',
    'pine-tv-btcusdt-conditional-orders-20261124-magnifier-v6.pine',
    'pine-tv-twse-2330-0958-20261123.json','pine-binance-twse-0958-replay-20261123.json',
    'pine-tv-twse-2330-0958-20261123-cross.csv','pine-tv-twse-2330-0958-20261123-1m.csv',
    'pine-tv-twse-2330-0958-20261123-2m.csv']
  // Native v6 probes (testdata/pine-tv-taiwan-v6-*, with the site responses
  // pine-site-taiwan-v6-*) and the reports scripts/pine-v6-reports.mjs replays
  // them into, which certify coverage rows for the build that wrote them. The
  // side-by-side review of chart looks keeps both sides' charts.
  const v6Inputs=readdirSync(resolve(reportRoot,'testdata')).filter(name=>/^pine-(?:tv|site)-taiwan-v6-[\w-]+\.(?:pine|json|json\.gz|png|csv)$/.test(name)||
    name==='pine-taiwan-v6-looks-20261206-verdicts.json')
  const v6Reports=existsSync(parityDirectory)?readdirSync(parityDirectory).filter(name=>/^pine-v6-(?:probe|logs|realtime)-[\w-]+\.json$/.test(name)):[]
  const directory = relative(webRoot, reportRoot) || '.'
  const tarVersion = execFileSync('tar', ['--version'], { encoding: 'utf8' })
  const changeDirectory = /^bsdtar\b/i.test(tarVersion) ? ['-C', directory] : [`-C ${directory}`]
  const archiveFiles = [...entries, ...replayScripts, 'tests/pine-drawing-limits.mjs', 'tests/pine-data-reference.test.mjs', 'tests/pine-worker.test.mjs', 'tests/pine-adjusted-weeks.test.mjs',
    'tests/pine-events.test.mjs', 'tests/pine-financial-source.test.mjs', ...changeDirectory,
    ...reports.map(name=>'reports/'+name), ...replayInputs.map(name=>'testdata/'+name),
    ...v6Reports.map(name=>'reports/'+name), ...v6Inputs.map(name=>'testdata/'+name),
    ...rustSources(resolve(webRoot, directory)),
    'scripts/pine-v6-probe.cjs','scripts/pine-v6-logs.cjs','scripts/pine-v6-reports.mjs','scripts/pine-tv-capture.js','scripts/pine-tv-ingest.mjs',
    'scripts/pine-taiwan-v6-realtime.cjs',
    'internal/httpapi/pine_libraries/RelativeValue-3-compat.pine',
    'internal/httpapi/pine_tsmc_earnings_releases.json','internal/httpapi/pine_tsmc_earnings_observations.json',
    'internal/httpapi/pine_tsmc_diluted_eps.json','internal/httpapi/pine_tsmc_financial_eps.json','internal/httpapi/pine_tsmc_filings.json',
    'internal/httpapi/pine_tsmc_diluted_share_bases.json',
    'internal/httpapi/pine_mops_financial_filings.json','internal/httpapi/pine_honhai_financial_notes.json',
    'internal/httpapi/pine_issuer_financial_eps.json','internal/httpapi/pine_issuer_share_basis.json','internal/httpapi/pine_globalwafers_costs.go','internal/httpapi/pine_globalwafers_costs.json',
    'internal/httpapi/pine_tsmc_common_shares.json','internal/httpapi/pine_events.go','internal/httpapi/pine_issuer_financial_eps.go',
    'internal/httpapi/pine_book_value.go','internal/httpapi/pine_book_value_capital.json','internal/httpapi/pine_book_value_test.go',
    'internal/httpapi/pine_balance_sheet.go','internal/httpapi/pine_balance_sheet_filings.json','internal/httpapi/pine_honhai_financial.go','internal/httpapi/pine_cashflows.go',
    'internal/httpapi/pine_balance_components.go','internal/httpapi/pine_balance_components.json','internal/httpapi/pine_balance_ratios.go',
    'internal/httpapi/pine_half_year_balances.go','internal/httpapi/pine_half_year_balances.json','internal/httpapi/pine_half_year_balances_test.go',
    'internal/httpapi/pine_half_year_sessions.json','internal/httpapi/pine_half_year_sessions_test.go',
    'internal/httpapi/pine_half_year_accounts.go','internal/httpapi/pine_half_year_accounts.json','internal/httpapi/pine_half_year_accounts_test.go',
    'internal/httpapi/pine_data_import.go','internal/httpapi/pine_browser_test.go','scripts/pine-taiwan-half-year-inputs.sql',
    'internal/httpapi/pine_adjusted_weeks_test.go','scripts/pine-taiwan-adjusted-weeks-inputs.sql',
    'scripts/pine-taiwan-cross-market-capture.cjs','scripts/pine-taiwan-hourly-arrays-capture.cjs',
    'internal/httpapi/pine_balance_ratios_test.go','internal/httpapi/pine_balance_sheets_test.go','internal/httpapi/pine_lower_timeframes_test.go',
    'internal/httpapi/pine_filed_source_test.go','internal/httpapi/pine_quarterly_source_test.go',
    'internal/httpapi/pine_minute_evidence_test.go','internal/httpapi/pine_script_names_test.go','internal/httpapi/pine_quote_table_test.go','internal/httpapi/datasets.go','internal/httpapi/pine_daily_volume.go',
    'scripts/pine-twse-block-history.py','internal/realtime/model.go','internal/realtime/model_test.go',
    'internal/store/migrations/025_recovery_evidence.sql','internal/store/migrations/032_historical_minute_ticks.sql','internal/store/migrations/046_stock_minute_volume_evidence.sql',
    'internal/httpapi/pine_profit_margins.go','internal/httpapi/pine_profit_margins_test.go','internal/httpapi/pine_revenue_costs_test.go','internal/httpapi/pine_tsmc_income_expenses.json',
    'internal/httpapi/pine_financial_eps.go','internal/httpapi/pine_fiscal_growth.go','internal/httpapi/pine_fiscal_growth_test.go','internal/httpapi/pine_tsmc_growth_revenue.json',
    'internal/httpapi/pine_shareholder_disclosures.json','internal/httpapi/pine_shareholders.go',
    'internal/httpapi/pine_profile_share_disclosures.json','internal/httpapi/pine_profile_shares.go','internal/httpapi/pine_profile_shares_test.go','internal/httpapi/market.go',
    'internal/httpapi/pine_economic_tw_rate.json','internal/httpapi/pine_economic_us_rate.json',
    'internal/httpapi/pine_economic_us_monthly.json','internal/httpapi/pine_economic_tw_monthly.json',
    'internal/httpapi/pine_split_notices.json','internal/httpapi/pine_twse_etf_splits.json',
    'internal/httpapi/pine_twse_dividend_notices.json','internal/httpapi/pine_dividend_revisions.json','internal/httpapi/pine_share_dividends.json',
    'internal/httpapi/pine_twse_block_history.json','internal/httpapi/pine_exchange_block_days.json.gz',
    'internal/httpapi/pine_equity_actions.json','internal/httpapi/pine_equity_revisions.json']
  // Raw native chart captures are part of the downloadable source. Let tar
  // write the archive directly so its size is independent of the stdout cap.
  const tempDirectory = mkdtempSync(resolve(tmpdir(), 'pine-source-'))
  const archive = resolve(tempDirectory, 'pine-source.tgz')
  try {
    execFileSync('tar', ['-czf', archive, '-T', '-'], { cwd: webRoot, input: archiveFiles.join('\n') + '\n' })
    return readFileSync(archive)
  } finally {
    if (existsSync(archive)) unlinkSync(archive)
    rmdirSync(tempDirectory)
  }
}

/** A build for a site whose server runs the Pine engine: the Pine script
 *  notification service calculates members' scripts whatever the pages
 *  offer, so the build carries the engine's source and licences even where
 *  its pages do not include the Pine workspace. The image build sets it. */
export const pineServerOffer = () => process.env.PINE_SERVER_OFFER === '1'

export function pineSourceOffer(): Plugin {
  let preview = false, release = false, server = false
  const notes = () => readFileSync(resolve(webRoot, 'pine-compatibility.md'))
  const scope = taiwanPineReleaseScope
  return {
    name: 'pine-source-offer',
    configResolved(config) {
      // Since the 2026-12-08 release the production build is the release build.
      release = ['pine-release', 'production'].includes(config.mode)
      preview = ['pine-preview', 'pine-release', 'production'].includes(config.mode)
      server = !preview && config.command === 'build' && pineServerOffer()
    },
    transformIndexHtml() {
      return [{tag:'meta',attrs:{name:'pine-chart-version',content:String(scope.version)}}]
    },
    configureServer(server) {
      server.middlewares.use('/pine-compatibility.txt', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(notes())
      })
      server.middlewares.use('/pine-coverage.csv', (_req, res) => {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.end(coverageCSV(undefined,scope))
      })
      server.middlewares.use('/pine-source.tgz', (_request, res, next) => {
        try { res.setHeader('Content-Type', 'application/gzip'); res.end(clientSources()) } catch (error) { next(error) }
      })
    },
    generateBundle: {
      // Vite replaces dynamic-import preload markers during generateBundle.
      // Fingerprint the final JS bytes that the stock page actually requests.
      order:'post',
      handler(_options,bundle) {
        if (server) {
          // No Pine page to certify: only what the engine's licences ask for.
          this.emitFile({ type: 'asset', fileName: 'pine-source.tgz', source: clientSources() })
          this.emitFile({ type: 'asset', fileName: 'pine-sources.txt', source: readFileSync(resolve(webRoot, 'pine-sources.md')) })
        }
        if (!preview) return
        const runtime = bundle['pine-runtime.js']
        if (runtime?.type !== 'asset') throw Error('缺少已編譯 Pine 引擎')
        const hash = createHash('sha256').update(runtime.source).digest('hex')
        const workspace = Object.values(bundle).find(chunk => chunk.type === 'chunk' && chunk.name === 'PineWorkspace')
        if (workspace?.type !== 'chunk') throw Error('缺少個股 Pine 圖表元件')
        const rendererHash = createHash('sha256').update(workspace.code).digest('hex')
        if (release) assertPineRelease(hash,rendererHash)
        const engine = bundle['pine-engine.wasm'], worker = bundle['pine-rust-worker.js']
        if (release && engine?.type === 'asset' && worker?.type === 'asset')
          assertBrowserEngine({engine:engine.source,worker:worker.source,runtime:runtime.source},new URL('pine-browser-engine.json',parityDirectory))
        this.emitFile({ type: 'asset', fileName: 'pine-compatibility.txt', source: notes() })
        this.emitFile({ type: 'asset', fileName: 'pine-coverage.csv', source: coverageCSV(hash,{...scope,rendererHash}) })
        this.emitFile({ type: 'asset', fileName: 'pine-source.tgz', source: clientSources() })
        this.emitFile({ type: 'asset', fileName: 'pine-sources.txt', source: readFileSync(resolve(webRoot, 'pine-sources.md')) })
      }
    },
  }
}
