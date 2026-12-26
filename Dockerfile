# The Rust Pine engine's time zones, as the Node that is served gives them: the
# JavaScript engine asks that one.
FROM node:22-bookworm-slim AS pine-zones
WORKDIR /pine-rs
COPY pine-rs/tools/zones.mjs tools/
RUN mkdir -p pine-vm/src && node tools/zones.mjs

# The Rust Pine engine: a program for the Pine script notifications, and a
# module for the browsers that can wait inside one (web/src/pine-wasm.ts). The
# module is built as pine-rs/tools/build-wasm.mjs does.
FROM rust:1.90-slim-bookworm AS pine-rust
WORKDIR /src
RUN rustup target add wasm32-unknown-unknown
COPY pine-rs/ ./
COPY --from=pine-zones /pine-rs/pine-vm/src/zones.txt pine-vm/src/zones.txt
RUN cargo build --release --locked -p pine-host && strip target/release/pine-host
RUN RUSTFLAGS='-C link-arg=-zstack-size=16777216' cargo build --profile wasm --locked --target wasm32-unknown-unknown -p pine-wasm

FROM node:22-bookworm-slim AS frontend
WORKDIR /src
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
COPY reports/pine-*-parity.json /reports/
COPY reports/pine-taiwan-price-sources.json reports/pine-taiwan-peer-prices.json reports/pine-taiwan-volume-history.json /reports/
COPY reports/pine-taiwan-signed-volume.json reports/pine-taiwan-nested-stock-history.json \
     reports/pine-taiwan-signed-volume-repeat.json reports/pine-taiwan-tuple-controls.json /reports/
COPY testdata/pine-tv-taiwan-signed-volume-20261128* testdata/pine-tv-taiwan-nested-history-20261128* \
     testdata/pine-tv-taiwan-signed-volume-repeat-20261129* testdata/pine-tv-taiwan-tuple-controls-20261129* \
     testdata/pine-site-taiwan-signed-volume-*-before.json.gz testdata/pine-site-taiwan-nested-history-*-before.json.gz \
     testdata/pine-site-taiwan-tuple-controls-20261129-before.json.gz testdata/pine-site-taiwan-volume-watchdog-20261129.json testdata/pine-site-taiwan-volume-watchdog-20261202.json testdata/pine-site-taiwan-volume-watchdog-20261203.json /testdata/
COPY testdata/pine-site-taiwan-volume-indicators-20261128-prices.json.gz testdata/pine-site-taiwan-calculation-modes-20261128-prices.json.gz \
     testdata/pine-site-taiwan-volume-indicators-20261128-api.json.gz testdata/pine-site-taiwan-volume-indicators-20261128-minutes.json.gz \
     testdata/pine-site-taiwan-minute-constituents-20261128-peer-api.json.gz testdata/pine-site-taiwan-minute-constituents-20261128-peer-minutes.json.gz /testdata/
COPY reports/pine-taiwan-timeframe-flags.json reports/pine-taiwan-named-palette.json reports/pine-taiwan-true-range.json /reports/
COPY reports/pine-taiwan-currency-literals.json reports/pine-taiwan-dollar.json reports/pine-taiwan-weekdays.json reports/pine-taiwan-peer-calendar.json /reports/
COPY reports/pine-drawing-limits.json reports/pine-dataset-syntax.json reports/pine-corpus.json reports/pine-corpus-loop-timing-20261127.json /reports/
COPY reports/pine-taiwan-sessions.json reports/pine-taiwan-weekly-monthly.json reports/pine-taiwan-calculated-bars.json \
     reports/pine-taiwan-earnings.json reports/pine-taiwan-eps-fields.json reports/pine-taiwan-financial-eps.json \
     reports/pine-taiwan-financial-filings.json reports/pine-taiwan-issuer-eps.json reports/pine-taiwan-share-basis.json reports/pine-taiwan-gwc-costs.json \
     reports/pine-taiwan-ttm.json reports/pine-taiwan-calendar-multiples.json reports/pine-taiwan-clock-boundaries.json reports/pine-taiwan-clock-composition.json reports/pine-taiwan-ticker-context.json \
     reports/pine-taiwan-corporate-calendar.json reports/pine-taiwan-halts.json reports/pine-taiwan-price-grid.json \
     reports/pine-taiwan-symbols.json reports/pine-taiwan-share-actions.json reports/pine-taiwan-rights-terms.json \
     reports/pine-taiwan-self-actions.json reports/pine-taiwan-3321-capital.json reports/pine-taiwan-lower-timeframes.json \
     reports/pine-taiwan-period-intrabars.json reports/pine-taiwan-libraries.json reports/pine-taiwan-relative-v3.json \
     reports/pine-taiwan-library-legend.json reports/pine-taiwan-for.json \
     reports/pine-taiwan-boolean.json reports/pine-taiwan-trend-events.json reports/pine-taiwan-conditional-limits.json reports/pine-taiwan-close-oca.json \
     reports/pine-taiwan-stop-limit.json reports/pine-taiwan-legacy-stop-limit.json /reports/
COPY reports/pine-taiwan-plot-offset.json reports/pine-taiwan-oscillators.json reports/pine-taiwan-bands.json /reports/
COPY reports/pine-taiwan-direction.json /reports/
COPY reports/pine-taiwan-exits.json reports/pine-taiwan-minute-exits.json /reports/
COPY reports/pine-taiwan-request-budget.json reports/pine-taiwan-nested-requests.json /reports/
COPY reports/pine-taiwan-zigzag.json reports/pine-taiwan-zigzag-projections.json reports/pine-taiwan-zigzag-updates.json /reports/
COPY reports/pine-taiwan-zigzag-periods.json reports/pine-taiwan-zigzag-inputs.json reports/pine-taiwan-zigzag-sampled.json /reports/
COPY reports/pine-taiwan-renko.json reports/pine-taiwan-synthetic-intrabars.json /reports/
COPY testdata/pine-tv-taiwan-renko-20261125.json testdata/pine-tv-taiwan-renko-20261125-*.pine \
     testdata/pine-tv-taiwan-renko-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-synthetic-intrabars-20261125.json testdata/pine-tv-taiwan-synthetic-intrabars-20261125-*.pine \
     testdata/pine-tv-taiwan-synthetic-intrabars-20261125-*.csv.gz /testdata/
COPY reports/pine-taiwan-atr-windows.json reports/pine-taiwan-request-count.json /reports/
COPY testdata/pine-tv-taiwan-atr-windows-20261125.json testdata/pine-tv-taiwan-atr-windows-20261125-*.pine \
     testdata/pine-tv-taiwan-atr-windows-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-request-count-20261125.json testdata/pine-tv-taiwan-request-count-20261125-*.pine \
     testdata/pine-tv-taiwan-request-count-20261125-*.csv.gz /testdata/
COPY reports/pine-taiwan-series-windows.json /reports/
COPY reports/pine-taiwan-quartiles.json /reports/
COPY reports/pine-taiwan-pivot-levels.json /reports/
COPY reports/pine-taiwan-panel-constants.json /reports/
COPY reports/pine-taiwan-timeframe-seconds.json /reports/
COPY reports/pine-taiwan-calendar-transitions.json /reports/
COPY testdata/pine-tv-taiwan-calendar-transitions-20261127* /testdata/
COPY reports/pine-taiwan-legacy-calendar-deltas.json /reports/
COPY reports/pine-taiwan-declared-main-period.json /reports/
COPY reports/pine-taiwan-nested-ticker.json /reports/
COPY reports/pine-taiwan-exchange-volume.json /reports/
COPY reports/pine-taiwan-price-arrows.json /reports/
COPY reports/pine-tsmc-filing-shares.json /reports/
COPY reports/pine-taiwan-trade-records.json /reports/
COPY testdata/pine-tv-taiwan-trade-records-20261127* testdata/pine-site-taiwan-trade-records-20261127-before.json /testdata/
COPY reports/pine-taiwan-trade-values.json /reports/
COPY testdata/pine-tv-taiwan-trade-values-20261128* testdata/pine-site-taiwan-trade-values-20261128-before.json /testdata/
COPY reports/pine-taiwan-equity-extremes.json /reports/
COPY testdata/pine-tv-taiwan-equity-extremes-20261128* testdata/pine-site-taiwan-equity-extremes-20261128-before.json.gz /testdata/
COPY reports/pine-taiwan-issuer-equity.json reports/pine-taiwan-candle-paths-v6.json reports/pine-taiwan-candle-paths-v6-legend.json /reports/
COPY testdata/pine-tv-taiwan-issuer-equity-20261128* testdata/pine-site-taiwan-issuer-equity-20261128.json.gz /testdata/
COPY reports/pine-taiwan-currency-codes.json /reports/
COPY testdata/pine-tv-taiwan-currency-codes-20261128* /testdata/
COPY reports/pine-taiwan-common-shares.json reports/pine-taiwan-annual-shares.json /reports/
COPY reports/pine-taiwan-profile-capital.json reports/pine-taiwan-profile-capital-legend.json /reports/
COPY testdata/pine-tv-taiwan-profile-capital-20261129* testdata/pine-site-taiwan-profile-capital-20261129* /testdata/
COPY testdata/pine-tv-taiwan-book-value-20261129* testdata/pine-site-taiwan-book-value-20261129* /testdata/
COPY reports/pine-taiwan-book-value.json /reports/
COPY testdata/pine-tv-taiwan-range-boxes-20261129* testdata/pine-site-taiwan-range-boxes-20261129-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-change-history-20261129* testdata/pine-site-taiwan-change-history-20261129-before.json.gz /testdata/
COPY reports/pine-taiwan-range-boxes*.json /reports/
COPY testdata/pine-tv-taiwan-weekly-inputs-20261129* /testdata/
COPY reports/pine-taiwan-weekly-inputs.json /reports/
COPY testdata/pine-tv-taiwan-strokes-20261129* testdata/pine-site-taiwan-strokes-20261129* /testdata/
COPY reports/pine-taiwan-strokes*.json /reports/
COPY testdata/pine-tv-taiwan-enum-inputs-20261129* testdata/pine-site-taiwan-enum-inputs-20261129-before.json.gz /testdata/
COPY reports/pine-taiwan-enum-inputs*.json /reports/
COPY testdata/pine-tv-taiwan-active-inputs-20261129* testdata/pine-site-taiwan-active-inputs-20261129-*.json.gz /testdata/
COPY reports/pine-taiwan-active-inputs*.json /reports/
COPY testdata/pine-tv-taiwan-footprint-rows-20261129* testdata/pine-site-taiwan-footprint-rows-20261129* /testdata/
COPY reports/pine-taiwan-footprint-rows*.json /reports/
COPY testdata/pine-tv-taiwan-resolution-units-20261129* testdata/pine-site-taiwan-resolution-units-20261129-before.json.gz testdata/pine-official-twse-2317-resolution-units-20250411.json.gz /testdata/
COPY reports/pine-taiwan-resolution-units.json /reports/
COPY testdata/pine-tv-taiwan-fiscal-growth-20261129* testdata/pine-site-taiwan-fiscal-growth-20261129* /testdata/
COPY reports/pine-taiwan-fiscal-growth.json /reports/
COPY testdata/pine-tv-taiwan-history-buffers-20261129* testdata/pine-site-taiwan-history-buffers-20261129-before.json.gz /testdata/
COPY reports/pine-taiwan-history-buffers.json /reports/
COPY testdata/pine-tv-taiwan-momentum-20261129* testdata/pine-tv-taiwan-momentum-probes-20261129* testdata/pine-tv-taiwan-momentum-compiler-20261129.json testdata/pine-site-taiwan-momentum-20261129* /testdata/
COPY reports/pine-taiwan-momentum.json /reports/
COPY testdata/pine-tv-taiwan-regular-minutes-20261129* testdata/pine-site-taiwan-regular-minutes-20261129-coverage.json /testdata/
COPY reports/pine-taiwan-regular-minutes.json /reports/
COPY testdata/pine-tv-taiwan-minute-reconciliation-20261202* testdata/pine-site-taiwan-minute-reconciliation-20261202* /testdata/
COPY testdata/pine-official-taiwan-block-day-20261202.json.gz testdata/pine-site-taiwan-exchange-block-days-*.json.gz /testdata/
COPY reports/pine-taiwan-minute-evidence.json /reports/
COPY reports/pine-browser-engine.json /reports/
COPY testdata/pine-tv-taiwan-script-names-20261202* testdata/pine-site-taiwan-script-name*-20261202*.json.gz /testdata/
COPY reports/pine-taiwan-script-names.json /reports/
COPY testdata/pine-tv-taiwan-table-cells-20261202* testdata/pine-site-taiwan-table-cells-20261202* /testdata/
COPY reports/pine-taiwan-table-cells.json reports/pine-taiwan-table-cells-legend.json /reports/
COPY testdata/pine-tv-taiwan-half-year-balances-20261202* testdata/pine-twse-taiwan-half-year-filings-20261202.json /testdata/
COPY testdata/pine-tv-taiwan-half-year-window-20261202* testdata/pine-site-taiwan-half-year-balances-20261202* /testdata/
COPY testdata/pine-tv-taiwan-half-year-components-20261203* testdata/pine-twse-honhai-comparatives-20261203.json testdata/pine-twse-honhai-half-year-tax-notes-20261203.json /testdata/
COPY testdata/pine-tv-taiwan-honhai-equity-accounts-20261203* testdata/pine-twse-honhai-convertible-bond-20261203.json /testdata/
COPY testdata/pine-tv-taiwan-honhai-equity-window-20261203* testdata/pine-site-taiwan-honhai-equity-accounts-20261203* /testdata/
COPY testdata/pine-tv-taiwan-fh-source-calendar-20261203* testdata/pine-site-taiwan-fh-source-calendar-20261203* testdata/pine-twse-taiwan-fh-sessions-20261203* /testdata/
COPY testdata/pine-tv-taiwan-filed-source-20261203* testdata/pine-tv-taiwan-filed-source-context-20261203* testdata/pine-site-taiwan-filed-source-20261203* /testdata/
COPY testdata/pine-tv-taiwan-quarterly-source-20261203* testdata/pine-site-taiwan-quarterly-source-20261203* /testdata/
COPY reports/pine-taiwan-quarterly-sources.json reports/pine-taiwan-quarterly-source-workspace.json /reports/
COPY testdata/pine-tv-taiwan-quarterly-precision-20261203* testdata/pine-site-taiwan-quarterly-precision-20261203* /testdata/
COPY reports/pine-taiwan-quarterly-precision.json reports/pine-taiwan-quarterly-precision-workspace.json /reports/
COPY testdata/pine-tv-taiwan-function-history-20261203* testdata/pine-site-taiwan-function-history-20261203* /testdata/
COPY reports/pine-taiwan-function-overloads.json reports/pine-taiwan-function-overloads-workspace.json /reports/
COPY testdata/pine-tv-taiwan-method-dispatch-20261203* testdata/pine-site-taiwan-method-dispatch-20261203* /testdata/
COPY reports/pine-taiwan-method-dispatch.json reports/pine-taiwan-method-dispatch-workspace.json /reports/
COPY testdata/pine-tv-taiwan-collection-loops-20261203* testdata/pine-site-taiwan-collection-loops-20261203* /testdata/
COPY reports/pine-taiwan-collection-loops.json reports/pine-taiwan-collection-loops-workspace.json /reports/
COPY testdata/pine-tv-taiwan-adjusted-weeks-20261203* testdata/pine-site-taiwan-adjusted-weeks-20261203* testdata/pine-site-taiwan-adjusted-weeks-20261208* /testdata/
COPY testdata/pine-tv-taiwan-week-replay-20261203* testdata/pine-site-taiwan-week-replay-20261203* testdata/pine-site-taiwan-week-replay-20261208* testdata/pine-tv-taiwan-request-bounds-20261203.pine /testdata/
COPY reports/pine-taiwan-adjusted-weeks.json reports/pine-taiwan-week-replay.json reports/pine-taiwan-adjusted-weeks-current.json reports/pine-taiwan-week-replay-current.json /reports/
COPY testdata/pine-tv-taiwan-closed-windows-20261203* testdata/pine-site-taiwan-closed-windows-20261203* testdata/pine-official-taiwan-equity-followup-20261202.json.gz /testdata/
COPY testdata/pine-tv-taiwan-trade-minutes-20261203* testdata/pine-site-taiwan-trade-minutes-20261203* testdata/pine-tv-taiwan-minute-request-depth-20261203* /testdata/
COPY reports/pine-taiwan-closed-windows.json reports/pine-taiwan-trade-minutes.json /reports/
COPY testdata/pine-tv-taiwan-color-*-20261203.pine testdata/pine-tv-taiwan-color-channels-20261203*.json* testdata/pine-site-taiwan-color-channels-20261203-*.json.gz /testdata/
COPY reports/pine-taiwan-color-channels.json reports/pine-taiwan-named-palette-20261203.json reports/pine-taiwan-currency-codes-20261203.json /reports/
COPY testdata/pine-tv-taiwan-oca-fills-20261203* testdata/pine-site-taiwan-oca-fills-20261203-workspace*.json.gz /testdata/
COPY reports/pine-taiwan-oca-fills.json reports/pine-taiwan-mixed-oca-20261203.json reports/pine-taiwan-strategy-constants-20261203.json /reports/
COPY testdata/pine-tv-taiwan-cross-market-fills-20261203* testdata/pine-site-taiwan-cross-market-fills-20261203* testdata/pine-tv-taiwan-weekly-monthly-20261124-warmup-v6.pine /testdata/
COPY testdata/pine-tv-taiwan-hourly-arrays-20261203* testdata/pine-site-taiwan-hourly-arrays-20261203-workspace.json.gz /testdata/
COPY reports/pine-taiwan-hourly-arrays.json /reports/
COPY reports/pine-taiwan-cross-market-fills.json reports/pine-taiwan-field-selectors-v6-20261203.json /reports/
COPY reports/pine-taiwan-color-channels-oca.json reports/pine-taiwan-named-palette-oca-20261203.json reports/pine-taiwan-currency-codes-oca-20261203.json /reports/
COPY reports/pine-taiwan-half-year-balances.json reports/pine-taiwan-half-year-workspace.json reports/pine-taiwan-honhai-equity-accounts.json /reports/
COPY reports/pine-taiwan-filed-sources.json reports/pine-taiwan-filed-source-workspace.json /reports/
COPY reports/pine-taiwan-honhai-equity-window.json reports/pine-taiwan-honhai-equity-workspace.json /reports/
COPY testdata/pine-tv-taiwan-table-row-metrics-20261202* testdata/pine-tv-taiwan-table-borders-20261202* testdata/pine-site-taiwan-table-row-metrics-20261202* /testdata/
COPY reports/pine-taiwan-table-rows.json reports/pine-taiwan-table-rows-legend.json /reports/
COPY testdata/pine-tv-taiwan-table-indices-20261202* testdata/pine-site-taiwan-table-indices-20261202* /testdata/
COPY reports/pine-taiwan-table-indices.json reports/pine-taiwan-table-indices-legend.json /reports/
COPY internal/httpapi/pine_quote_table_test.go /internal/httpapi/
COPY internal/httpapi/pine_minute_evidence_test.go internal/httpapi/pine_script_names_test.go internal/httpapi/datasets.go internal/httpapi/pine_daily_volume.go /internal/httpapi/
COPY scripts/pine-twse-block-history.py scripts/pine-taiwan-half-year-inputs.sql scripts/pine-taiwan-adjusted-weeks-inputs.sql /scripts/
COPY scripts/pine-taiwan-cross-market-capture.cjs scripts/pine-taiwan-hourly-arrays-capture.cjs /scripts/
COPY internal/realtime/model.go internal/realtime/model_test.go /internal/realtime/
COPY internal/store/migrations/025_recovery_evidence.sql internal/store/migrations/032_historical_minute_ticks.sql internal/store/migrations/046_stock_minute_volume_evidence.sql /internal/store/migrations/
# The v6 scope also replays earlier captures and the financial endpoints
# against which the year-over-year fields were regression-tested.
COPY testdata/pine-tv-taiwan-*-20261127* testdata/pine-site-taiwan-*-20261127* \
     testdata/pine-tv-taiwan-*-20261128* testdata/pine-site-taiwan-*-20261128* /testdata/
COPY reports/pine-taiwan-issuer-profiles.json reports/pine-taiwan-balance-sheets.json reports/pine-taiwan-drawing-arrays.json \
     reports/pine-taiwan-account-currency.json reports/pine-taiwan-volume-indicators.json reports/pine-taiwan-calculation-modes.json \
     reports/pine-taiwan-equity-arithmetic.json reports/pine-taiwan-margin-calls.json reports/pine-taiwan-mode-library.json \
     reports/pine-taiwan-balance-ratios.json reports/pine-taiwan-financial-precision.json reports/pine-taiwan-equity-ticker-options.json \
     reports/pine-taiwan-profit-margins.json reports/pine-taiwan-revenue-costs.json reports/pine-taiwan-chart-endpoints.json \
     reports/pine-taiwan-timestamps.json reports/pine-taiwan-polylines.json reports/pine-taiwan-polyline-collection.json \
     reports/pine-taiwan-polyline-allocation.json reports/pine-taiwan-minute-constituents.json reports/pine-taiwan-display.json \
     reports/pine-taiwan-display-legend.json reports/pine-taiwan-volume-format.json reports/pine-taiwan-volume-format-legend.json \
     reports/pine-taiwan-format-constants.json reports/pine-taiwan-quote-strings.json reports/pine-taiwan-twenty-week.json \
     reports/pine-taiwan-trix.json reports/pine-taiwan-plot-styles.json reports/pine-taiwan-candle-paths.json /reports/
COPY testdata/pine-tv-taiwan-common-shares-20261128* testdata/pine-site-taiwan-common-shares-20261128* /testdata/
COPY testdata/pine-tv-taiwan-annual-shares-20261129* testdata/pine-site-taiwan-annual-shares-20261129* testdata/pine-tv-taiwan-share-profiles-20261129* testdata/pine-site-taiwan-share-profiles-20261129* /testdata/
COPY reports/pine-taiwan-holder-profiles.json reports/pine-taiwan-holder-profiles-legend.json /reports/
COPY testdata/pine-tv-taiwan-holder-profiles-20261128* testdata/pine-site-taiwan-holder-profiles-20261128* testdata/pine-site-taiwan-holder-register-20261128.json testdata/pine-twse-0050-volume-20251121.json.gz /testdata/
COPY testdata/pine-tv-tsmc-filing-shares-20261127* testdata/pine-site-tsmc-filing-shares-20261127-*.json /testdata/
COPY testdata/pine-tv-taiwan-price-arrows-20261127* /testdata/
COPY testdata/pine-tv-taiwan-exchange-volume-20261127* testdata/pine-site-taiwan-exchange-volume-20261127* testdata/pine-official-taiwan-block-day-20261127.json.gz testdata/pine-official-tpex-5274-202206.json.gz /testdata/
COPY testdata/pine-tv-taiwan-nested-ticker-20261127* testdata/pine-site-taiwan-nested-ticker-20261127*.json /testdata/
COPY testdata/pine-tv-taiwan-declared-main-period-20261127* testdata/pine-site-taiwan-declared-main-period-20261127-before.json /testdata/
COPY testdata/pine-tv-taiwan-legacy-calendar-deltas-20261127* testdata/pine-site-taiwan-legacy-calendar-deltas-20261127-before.json /testdata/
COPY reports/pine-taiwan-timeframe-arguments.json /reports/
COPY reports/pine-taiwan-chart-types.json /reports/
COPY testdata/pine-tv-taiwan-chart-types-20261127* testdata/pine-site-taiwan-chart-types-20261127-before.json /testdata/
COPY testdata/pine-tv-taiwan-timeframe-arguments-20261127* testdata/pine-site-taiwan-timeframe-arguments-20261127-before.json /testdata/
COPY reports/pine-taiwan-cross-ranges.json /reports/
COPY reports/pine-taiwan-session-flags.json reports/pine-taiwan-hour-grid.json /reports/
COPY testdata/pine-tv-taiwan-hour-grid-20261127* testdata/pine-site-taiwan-hour-grid-20261127* /testdata/
COPY reports/pine-taiwan-assignments.json reports/pine-taiwan-typed-assignments.json /reports/
COPY reports/pine-taiwan-strategy-account.json reports/pine-taiwan-strategy-fees.json reports/pine-taiwan-strategy-sizing.json reports/pine-taiwan-strategy-positions.json /reports/
COPY reports/pine-taiwan-volume-pressure.json /reports/
COPY testdata/pine-tv-taiwan-volume-pressure-20261127* testdata/pine-site-taiwan-volume-pressure-20261127-before.json.gz /testdata/
COPY reports/pine-taiwan-window-momentum.json /reports/
COPY reports/pine-taiwan-stochastic.json /reports/
COPY reports/pine-taiwan-weekly-benchmark.json /reports/
COPY testdata/pine-tv-taiwan-weekly-benchmark-20261127* /testdata/
COPY reports/pine-taiwan-etf-volume.json /reports/
COPY reports/pine-taiwan-field-selectors.json /reports/
COPY reports/pine-taiwan-weekly-merge-inputs.json /reports/
COPY reports/pine-taiwan-price-math.json /reports/
COPY reports/pine-taiwan-strategy-constants.json /reports/
COPY reports/pine-taiwan-mixed-oca.json /reports/
COPY testdata/pine-tv-taiwan-mixed-oca-20261127* testdata/pine-site-taiwan-mixed-oca-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-strategy-constants-20261127* testdata/pine-site-taiwan-strategy-constants-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-price-math-20261127* testdata/pine-site-taiwan-price-math-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-weekly-merge-inputs-20261127* testdata/pine-site-taiwan-weekly-merge-inputs-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-field-selectors-20261127* testdata/pine-site-taiwan-field-selectors-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-etf-volume-20261127* testdata/pine-site-taiwan-etf-volume-20261127-api.json testdata/pine-official-twse-00981a-volume-20261127.json.gz /testdata/
COPY testdata/pine-tv-taiwan-stochastic-20261127* testdata/pine-site-taiwan-stochastic-20261127-before.json.gz /testdata/
COPY reports/pine-taiwan-signal-markers.json /reports/
COPY testdata/pine-tv-taiwan-signal-markers-20261127* testdata/pine-site-taiwan-signal-markers-20261127-before.json.gz /testdata/
COPY reports/pine-taiwan-marker-glyphs.json /reports/
COPY testdata/pine-tv-taiwan-marker-glyphs-20261127* /testdata/
COPY reports/pine-taiwan-stock-sizes.json /reports/
COPY reports/pine-taiwan-drawing-constants.json /reports/
COPY testdata/pine-tv-taiwan-drawing-constants-20261127* testdata/pine-site-taiwan-drawing-constants-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-stock-sizes-20261127* testdata/pine-site-taiwan-stock-sizes-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-window-momentum-20261127* testdata/pine-site-taiwan-window-momentum-20261127*before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-strategy-account-20261127* testdata/pine-site-taiwan-strategy-account-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-strategy-fees-20261127* testdata/pine-site-taiwan-strategy-fees-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-strategy-positions-20261127* testdata/pine-site-taiwan-strategy-positions-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-strategy-sizing-20261127* testdata/pine-site-taiwan-strategy-sizing-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-assignments-20261127* testdata/pine-site-taiwan-assignments-20261127*-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-session-flags-20261127* testdata/pine-site-taiwan-session-flags-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-cross-ranges-20261127* testdata/pine-site-taiwan-cross-ranges-20261127-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-panel-constants-20261126* testdata/pine-site-taiwan-panel-constants-20261126-before.json /testdata/
COPY reports/pine-taiwan-legacy-merge-options.json /reports/
COPY testdata/pine-tv-taiwan-legacy-merge-options-20261126* testdata/pine-site-taiwan-legacy-merge-options-20261126-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-pivot-levels-20261126* testdata/pine-site-taiwan-pivot-levels-20261126-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-quartiles-20261126* testdata/pine-site-taiwan-quartiles-20261126-before.json /testdata/
COPY testdata/pine-tv-taiwan-series-windows-20261125.json testdata/pine-tv-taiwan-series-windows-20261125-*.pine \
     testdata/pine-tv-taiwan-series-windows-20261125-*.csv.gz /testdata/
COPY reports/pine-taiwan-hour-data.json /reports/
COPY testdata/pine-tv-taiwan-hour-data-20261125.json testdata/pine-tv-taiwan-hour-data-20261125-*.pine \
     testdata/pine-tv-taiwan-hour-data-20261125-*.csv.gz testdata/pine-site-taiwan-hour-data-20261125.json.gz /testdata/
COPY reports/pine-taiwan-missing-series.json /reports/
COPY testdata/pine-tv-taiwan-missing-series-20261125.json testdata/pine-tv-taiwan-missing-series-20261125-*.pine \
     testdata/pine-tv-taiwan-missing-series-20261125-*.csv.gz /testdata/
COPY reports/pine-taiwan-risk.json reports/pine-taiwan-legacy-risk.json /reports/
COPY testdata/pine-tv-taiwan-risk-20261125.json testdata/pine-tv-taiwan-risk-20261125-*.pine \
     testdata/pine-tv-taiwan-risk-20261125-*.csv.gz testdata/pine-tv-taiwan-risk-20261125-*.txt.gz /testdata/
COPY testdata/pine-tv-taiwan-legacy-risk-20261125.json testdata/pine-tv-taiwan-legacy-risk-20261125-*.pine /testdata/
COPY reports/pine-taiwan-arrays.json /reports/
COPY testdata/pine-tv-taiwan-arrays-20261125.json testdata/pine-tv-taiwan-arrays-20261125-*.pine \
     testdata/pine-tv-taiwan-arrays-20261125-*.txt.gz /testdata/
COPY reports/pine-taiwan-collections.json /reports/
COPY testdata/pine-tv-taiwan-collections-20261125.json testdata/pine-tv-taiwan-collections-20261125-*.pine \
     testdata/pine-tv-taiwan-collections-20261125-*.txt.gz /testdata/
COPY reports/pine-taiwan-vwap.json /reports/
COPY testdata/pine-tv-taiwan-vwap-20261125.json testdata/pine-tv-taiwan-vwap-20261125-*.pine \
     testdata/pine-tv-taiwan-vwap-20261125-*.txt.gz /testdata/
COPY reports/pine-taiwan-volume-periods.json reports/pine-taiwan-inputs.json reports/pine-taiwan-legacy-params.json /reports/
COPY testdata/pine-tv-taiwan-inputs-20261125.json testdata/pine-tv-taiwan-inputs-20261125-*.pine \
     testdata/pine-tv-taiwan-inputs-20261125-*.txt.gz /testdata/
COPY testdata/pine-tv-taiwan-legacy-params-20261125.json testdata/pine-tv-taiwan-legacy-params-20261125-*.pine \
     testdata/pine-tv-taiwan-legacy-params-20261125-data-window.json.gz /testdata/
COPY reports/pine-taiwan-request-expressions.json /reports/
COPY testdata/pine-tv-taiwan-request-expressions-20261125.json testdata/pine-tv-taiwan-request-expressions-20261125-*.pine \
     testdata/pine-tv-taiwan-request-expressions-20261125-data-window.json.gz /testdata/
COPY reports/pine-taiwan-nested-expressions.json /reports/
COPY testdata/pine-tv-taiwan-nested-expressions-20261125.json testdata/pine-tv-taiwan-nested-expressions-20261125-*.pine \
     testdata/pine-tv-taiwan-nested-expressions-20261125*data-window.json.gz /testdata/
COPY reports/pine-taiwan-nested-ltf.json /reports/
COPY testdata/pine-tv-taiwan-nested-ltf-20261125.json testdata/pine-tv-taiwan-nested-ltf-20261125-*.pine \
     testdata/pine-tv-taiwan-nested-ltf-20261125-*.csv.gz testdata/pine-tv-taiwan-calculated-bars-20261124.json \
     testdata/pine-tv-taiwan-calculated-bars-20261124-raw-6488-1d.csv.gz /testdata/
COPY reports/pine-taiwan-nested-arguments.json /reports/
COPY testdata/pine-tv-taiwan-nested-arguments-20261126.json testdata/pine-tv-taiwan-nested-arguments-20261126-*.pine \
     testdata/pine-tv-taiwan-nested-arguments-20261126-data-window.json.gz /testdata/
COPY reports/pine-taiwan-nested-merges.json /reports/
COPY testdata/pine-tv-taiwan-nested-merges-20261126.json testdata/pine-tv-taiwan-nested-merges-20261126-*.pine \
     testdata/pine-tv-taiwan-nested-merges-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-declaration.json /reports/
COPY testdata/pine-tv-taiwan-declaration-20261126.json testdata/pine-tv-taiwan-declaration-20261126-*.pine \
     testdata/pine-tv-taiwan-declaration-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-bar-states.json /reports/
COPY testdata/pine-tv-taiwan-bar-states-20261126.json testdata/pine-tv-taiwan-bar-states-20261126-*.pine \
     testdata/pine-tv-taiwan-bar-states-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-function-history.json /reports/
COPY testdata/pine-tv-taiwan-function-history-20261126.json testdata/pine-tv-taiwan-function-history-20261126-*.pine \
     testdata/pine-tv-taiwan-function-history-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-scope-history.json /reports/
COPY testdata/pine-tv-taiwan-scope-history-20261126.json testdata/pine-tv-taiwan-scope-history-20261126-*.pine \
     testdata/pine-tv-taiwan-scope-history-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-weighted-indicators.json /reports/
COPY testdata/pine-tv-taiwan-weighted-indicators-20261126.json testdata/pine-tv-taiwan-weighted-indicators-20261126-*.pine \
     testdata/pine-tv-taiwan-weighted-indicators-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-drawings.json /reports/
COPY testdata/pine-tv-taiwan-drawings-20261126.json testdata/pine-tv-taiwan-drawings-20261126-*.pine \
     testdata/pine-tv-taiwan-drawings-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-runtime-locations.json /reports/
COPY testdata/pine-tv-taiwan-runtime-locations-20261126.json testdata/pine-tv-taiwan-runtime-locations-20261126-*.pine \
     testdata/pine-tv-taiwan-runtime-locations-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-tables.json /reports/
COPY testdata/pine-tv-taiwan-tables-20261126.json testdata/pine-tv-taiwan-tables-20261126-*.pine \
     testdata/pine-tv-taiwan-tables-20261126-*.csv.gz testdata/pine-tv-taiwan-tables-20261126-*.png /testdata/
COPY reports/pine-taiwan-plot-budget.json /reports/
COPY testdata/pine-tv-taiwan-plot-budget-20261126.json testdata/pine-tv-taiwan-plot-budget-20261126-*.pine \
     testdata/pine-tv-taiwan-plot-budget-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-legacy-colors.json /reports/
COPY testdata/pine-tv-taiwan-legacy-colors-20261126.json testdata/pine-tv-taiwan-legacy-colors-20261126-*.pine \
     testdata/pine-tv-taiwan-legacy-colors-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-color-series.json reports/pine-taiwan-color-calls.json /reports/
COPY testdata/pine-tv-taiwan-color-series-20261126.json testdata/pine-tv-taiwan-color-series-20261126-*.pine \
     testdata/pine-tv-taiwan-color-series-20261126-*.csv.gz testdata/pine-site-taiwan-color-series-20261126-before.json /testdata/
COPY testdata/pine-tv-taiwan-color-calls-20261126.json testdata/pine-tv-taiwan-color-calls-20261126-*.pine \
     testdata/pine-tv-taiwan-color-calls-20261126-*.csv.gz testdata/pine-site-taiwan-color-calls-20261126-before.json /testdata/
COPY reports/pine-taiwan-format-types.json /reports/
COPY testdata/pine-tv-taiwan-format-types-20261126.json testdata/pine-tv-taiwan-format-types-20261126-*.pine \
     testdata/pine-tv-taiwan-format-types-20261126-*.csv.gz testdata/pine-site-taiwan-format-types-20261126-before.json /testdata/
COPY reports/pine-taiwan-iteration.json /reports/
COPY testdata/pine-tv-taiwan-iteration-20261126.json testdata/pine-tv-taiwan-iteration-20261126-*.pine \
     testdata/pine-tv-taiwan-iteration-20261126-*.csv.gz testdata/pine-site-taiwan-iteration-20261126-before.json /testdata/
COPY reports/pine-taiwan-loop-data.json /reports/
COPY testdata/pine-tv-taiwan-loop-data-20261126.json testdata/pine-tv-taiwan-loop-data-20261126-*.pine \
     testdata/pine-tv-taiwan-loop-data-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-source-lines.json /reports/
COPY testdata/pine-tv-taiwan-source-lines-20261126.json testdata/pine-tv-taiwan-source-lines-20261126-*.pine \
     testdata/pine-tv-taiwan-source-lines-20261126-*.csv.gz testdata/pine-site-taiwan-source-lines-20261126-before.json /testdata/
COPY reports/pine-taiwan-legacy-type-checks.json /reports/
COPY testdata/pine-tv-taiwan-legacy-type-checks-20261126.json testdata/pine-tv-taiwan-legacy-type-checks-20261126-*.pine \
     testdata/pine-tv-taiwan-legacy-type-checks-20261126-*.csv.gz testdata/pine-site-taiwan-legacy-type-checks-20261126-before.json /testdata/
COPY reports/pine-taiwan-legacy-ranks.json /reports/
COPY testdata/pine-tv-taiwan-legacy-ranks-20261126.json testdata/pine-tv-taiwan-legacy-ranks-20261126-*.pine \
     testdata/pine-tv-taiwan-legacy-ranks-20261126-*.csv.gz testdata/pine-site-taiwan-legacy-ranks-20261126-before.json /testdata/
COPY reports/pine-taiwan-ticker-inherit.json /reports/
COPY testdata/pine-tv-taiwan-ticker-inherit-20261126.json testdata/pine-tv-taiwan-ticker-inherit-20261126-*.pine \
     testdata/pine-tv-taiwan-ticker-inherit-20261126-*.csv.gz testdata/pine-site-taiwan-ticker-inherit-20261126-before.json /testdata/
COPY reports/pine-taiwan-ticker-stock-options.json /reports/
COPY testdata/pine-tv-taiwan-ticker-stock-options-20261126.json testdata/pine-tv-taiwan-ticker-stock-options-20261126-*.pine \
     testdata/pine-tv-taiwan-ticker-stock-options-20261126-*.csv.gz testdata/pine-site-taiwan-ticker-stock-options-20261126-before.json /testdata/
COPY reports/pine-taiwan-strings.json /reports/
COPY testdata/pine-tv-taiwan-strings-20261126.json testdata/pine-tv-taiwan-strings-20261126-*.pine \
     testdata/pine-tv-taiwan-strings-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-intrabar-objects.json /reports/
COPY testdata/pine-tv-taiwan-intrabar-objects-20261126.json testdata/pine-tv-taiwan-intrabar-objects-20261126-*.pine \
     testdata/pine-tv-taiwan-intrabar-objects-20261126-*.csv.gz /testdata/
COPY reports/pine-taiwan-live-intrabars.json /reports/
COPY testdata/pine-tv-taiwan-live-intrabars-20261126.json testdata/pine-tv-taiwan-live-intrabars-20261126-*.pine \
     testdata/pine-tv-taiwan-live-intrabars-20261126-*.csv.gz testdata/pine-site-taiwan-live-intrabars-20261126-*.json \
     testdata/pine-site-taiwan-live-intrabars-20261126-sampled.ndjson.gz /testdata/
COPY reports/pine-tsmc-fiscal-periods.json /reports/
COPY testdata/pine-tv-tsmc-fiscal-periods-20261126.json testdata/pine-tv-tsmc-fiscal-periods-20261126-*.pine \
     testdata/pine-tv-tsmc-fiscal-periods-20261126-*.csv.gz testdata/pine-site-tsmc-fiscal-periods-20261126.json /testdata/
COPY testdata/pine-tv-taiwan-volume-periods-20261125.json testdata/pine-tv-taiwan-volume-periods-20261125-*.pine \
     testdata/pine-tv-taiwan-volume-periods-20261125-*.txt.gz testdata/pine-site-taiwan-volume-periods-20261125.json.gz \
     testdata/pine-tv-taiwan-weekly-monthly-20261124.json testdata/pine-tv-taiwan-weekly-monthly-20261124-2330-1w-v6.csv.gz \
     testdata/pine-tv-taiwan-weekly-monthly-20261124-2330-1m-v6.csv.gz testdata/pine-tv-taiwan-weekly-monthly-20261124-6488-1m-v6.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-trend-events-20261125.json testdata/pine-tv-taiwan-trend-events-20261125-*.pine \
     testdata/pine-tv-taiwan-trend-events-20261125-*.csv.gz testdata/pine-site-taiwan-trend-events-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-plot-offset-20261125.json testdata/pine-tv-taiwan-plot-offset-20261125-*.pine \
     testdata/pine-tv-taiwan-plot-offset-20261125-*.csv.gz testdata/pine-site-taiwan-plot-offset-20261124.json /testdata/
COPY testdata/pine-tv-taiwan-oscillators-20261125.json testdata/pine-tv-taiwan-oscillators-20261125-*.pine \
     testdata/pine-tv-taiwan-oscillators-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-bands-20261125.json testdata/pine-tv-taiwan-bands-20261125-*.pine \
     testdata/pine-tv-taiwan-bands-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-direction-20261125.json testdata/pine-tv-taiwan-direction-20261125-*.pine \
     testdata/pine-tv-taiwan-direction-20261125-*.csv.gz testdata/pine-site-taiwan-direction-20261124-15.json /testdata/
COPY testdata/pine-tv-taiwan-exits-20261125.json testdata/pine-tv-taiwan-exits-20261125-*.pine \
     testdata/pine-tv-taiwan-exits-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-minute-exits-20261125.json testdata/pine-tv-taiwan-minute-exits-20261125-*.pine \
     testdata/pine-tv-taiwan-minute-exits-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-request-budget-20261125.json testdata/pine-tv-taiwan-request-budget-20261125-*.pine \
     testdata/pine-tv-taiwan-request-budget-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-nested-requests-20261125.json testdata/pine-tv-taiwan-nested-requests-20261125-*.pine \
     testdata/pine-tv-taiwan-nested-requests-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-zigzag-20261125.json testdata/pine-tv-taiwan-zigzag-20261125-*.pine \
     testdata/pine-tv-taiwan-zigzag-20261125-*.csv.gz testdata/pine-tv-library-TradingView-ZigZag-9.pine /testdata/
COPY testdata/pine-tv-taiwan-zigzag-periods-20261126.json testdata/pine-tv-taiwan-zigzag-periods-20261126-*.pine \
     testdata/pine-tv-taiwan-zigzag-periods-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-zigzag-inputs-20261126.json testdata/pine-tv-taiwan-zigzag-inputs-20261126-*.pine \
     testdata/pine-tv-taiwan-zigzag-inputs-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-zigzag-revisions-20261126* testdata/pine-site-taiwan-zigzag-sampled-20261126.json.gz /testdata/
COPY testdata/pine-tv-taiwan-zigzag-projections-20261125.json testdata/pine-tv-taiwan-zigzag-projections-20261125-*.pine \
     testdata/pine-tv-taiwan-zigzag-projections-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-zigzag-updates-20261125.json testdata/pine-tv-taiwan-zigzag-updates-20261125-*.pine \
     testdata/pine-tv-taiwan-zigzag-updates-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-ttm-20261124.json testdata/pine-tv-taiwan-ttm-20261124.pine \
     testdata/pine-tv-taiwan-ttm-20261124-*.csv.gz testdata/pine-site-tsmc-ttm-20261124.json \
     testdata/pine-site-tsmc-financial-eps-20261124.json /testdata/
COPY testdata/pine-tv-taiwan-financial-components-20261125.json testdata/pine-tv-taiwan-financial-components-20261125.pine \
     testdata/pine-tv-taiwan-financial-components-20261125-*.csv.gz testdata/pine-site-tsmc-financial-components-20261125.json /testdata/
COPY testdata/pine-tv-taiwan-financial-filings-20261125.json testdata/pine-tv-taiwan-financial-filings-20261125-*.pine \
     testdata/pine-tv-taiwan-financial-filings-20261125-*.csv.gz testdata/pine-site-taiwan-financial-filings-20261125.json /testdata/
COPY testdata/pine-tv-taiwan-eps-components-20261125.json testdata/pine-tv-taiwan-eps-components-20261125-*.pine \
     testdata/pine-tv-taiwan-eps-components-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-share-basis-20261125.json testdata/pine-tv-taiwan-share-basis-20261125-*.pine \
     testdata/pine-tv-taiwan-share-basis-20261125-*.csv.gz testdata/pine-site-taiwan-share-basis-20261125.json /testdata/
COPY testdata/pine-tv-taiwan-gwc-costs-20261125.json testdata/pine-tv-taiwan-gwc-costs-20261125-*.pine \
     testdata/pine-tv-taiwan-gwc-costs-20261125-*.csv.gz testdata/pine-site-taiwan-gwc-costs-20261125.json /testdata/
COPY testdata/pine-tv-taiwan-financial-eps-20261124.json testdata/pine-tv-taiwan-financial-eps-20261124-*.pine \
     testdata/pine-tv-taiwan-financial-eps-20261124-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-calendar-multiples-20261124.json testdata/pine-tv-taiwan-calendar-multiples-20261124-*.pine \
     testdata/pine-tv-taiwan-calendar-multiples-20261124-*.csv.gz testdata/pine-site-calendar-multiples-20261124.json /testdata/
COPY testdata/pine-tv-taiwan-clock-boundaries-20261126.json testdata/pine-tv-taiwan-clock-boundaries-20261126-*.pine \
     testdata/pine-tv-taiwan-clock-boundaries-20261126-composition.json testdata/pine-site-taiwan-clock-composition-20261126-before.json \
     testdata/pine-tv-taiwan-clock-boundaries-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-price-sources-20261126.json testdata/pine-tv-taiwan-price-sources-20261126-*.pine \
     testdata/pine-tv-taiwan-price-sources-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-peer-prices-20261126.json testdata/pine-tv-taiwan-peer-prices-20261126-*.pine \
     testdata/pine-tv-taiwan-peer-prices-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-currency-literals-20261126.json testdata/pine-tv-taiwan-currency-literals-20261126-*.pine \
     testdata/pine-tv-taiwan-currency-literals-20261126-*.csv.gz testdata/pine-site-taiwan-currency-literals-20261126-before.json /testdata/
COPY testdata/pine-tv-taiwan-dollar-20261126.json testdata/pine-tv-taiwan-dollar-20261126-*.pine \
     testdata/pine-tv-taiwan-dollar-20261126-*.csv.gz testdata/pine-site-taiwan-dollar-20261126-before.json /testdata/
COPY testdata/pine-tv-taiwan-weekdays-20261126.json testdata/pine-tv-taiwan-weekdays-20261126-*.pine \
     testdata/pine-tv-taiwan-weekdays-20261126-*.csv.gz testdata/pine-site-taiwan-weekdays-20261126-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-volume-history-20261126.json testdata/pine-tv-taiwan-volume-history-20261126-*.pine \
     testdata/pine-tv-taiwan-volume-history-20261126-*.csv.gz testdata/pine-site-taiwan-volume-history-20261126-prices.json.gz \
     testdata/pine-site-taiwan-volume-history-20261126-peer.json /testdata/
COPY testdata/pine-tv-taiwan-timeframe-flags-20261126.json testdata/pine-tv-taiwan-timeframe-flags-20261126-*.pine \
     testdata/pine-tv-taiwan-timeframe-flags-20261126-*.csv.gz testdata/pine-site-taiwan-timeframe-flags-20261126-*.json.gz /testdata/
COPY testdata/pine-tv-taiwan-true-range-20261126* testdata/pine-site-taiwan-true-range-20261126-*.json.gz /testdata/
COPY testdata/pine-tv-taiwan-named-palette-20261126.json testdata/pine-tv-taiwan-named-palette-20261126-*.pine \
     testdata/pine-tv-taiwan-named-palette-20261126-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-peer-calendar-20261126.json testdata/pine-tv-taiwan-peer-calendar-20261126-*.pine \
     testdata/pine-tv-taiwan-peer-calendar-20261126-*.csv.gz testdata/pine-site-taiwan-peer-calendar-20261126-before.json.gz /testdata/
COPY testdata/pine-tv-taiwan-ticker-context-20261124.json testdata/pine-tv-taiwan-ticker-context-20261124-*.pine \
     testdata/pine-tv-taiwan-ticker-context-20261124-*.csv.gz testdata/pine-site-taiwan-ticker-context-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-corporate-calendar-20261124.json testdata/pine-tv-taiwan-corporate-calendar-20261124-*.pine \
     testdata/pine-tv-taiwan-corporate-calendar-20261124-*.csv.gz testdata/pine-site-taiwan-corporate-calendar-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-dividend-precision-20261126* testdata/pine-site-taiwan-dividend-precision-api-20261126.json /testdata/
COPY testdata/pine-tv-taiwan-dividend-history-20261126* testdata/pine-site-taiwan-dividend-history-* \
     testdata/pine-official-twse-block-history-202108-202111.json.gz testdata/pine-official-twse-block-history-20261126.json.gz /testdata/
COPY internal/httpapi/pine_twse_block_history.json /internal/httpapi/
COPY internal/httpapi/pine_exchange_block_days.json.gz /internal/httpapi/
COPY testdata/pine-tv-taiwan-halts-20261124.json testdata/pine-tv-taiwan-halts-20261124-*.pine \
     testdata/pine-tv-taiwan-halts-20261124-*.csv.gz testdata/pine-site-taiwan-halts-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-price-grid-20261124.json testdata/pine-tv-taiwan-price-grid-20261124-*.pine \
     testdata/pine-tv-taiwan-price-grid-20261124-*.csv.gz testdata/pine-site-taiwan-price-grid-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-symbols-20261124.json testdata/pine-tv-taiwan-symbols-20261124-*.pine \
     testdata/pine-tv-taiwan-symbols-20261124-*.csv.gz testdata/pine-twse-isin-20261124.json \
     testdata/pine-site-taiwan-5904-stock-dividend-20261124.json /testdata/
COPY testdata/pine-tv-taiwan-share-actions-20261124.json testdata/pine-tv-taiwan-share-actions-20261124-*.pine \
     testdata/pine-tv-taiwan-share-actions-20261124-*.csv.gz testdata/pine-site-taiwan-share-actions-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-rights-terms-20261124.json testdata/pine-tv-taiwan-rights-terms-20261124-*.pine \
     testdata/pine-tv-taiwan-rights-terms-20261124-*.csv.gz testdata/pine-site-taiwan-rights-terms-20261124.json.gz \
     testdata/pine-official-taiwan-actions-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-self-actions-20261124.json testdata/pine-tv-taiwan-self-actions-20261124-*.pine \
     testdata/pine-tv-taiwan-self-actions-20261124-*.csv.gz testdata/pine-site-taiwan-self-actions-20261124.json.gz \
     testdata/pine-official-taiwan-action-revisions-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-3321-capital-20261124.json testdata/pine-tv-taiwan-3321-capital-20261124-*.pine \
     testdata/pine-tv-taiwan-3321-capital-20261124-*.csv.gz testdata/pine-tv-taiwan-3321-split-history-20261124-*.pine \
     testdata/pine-tv-taiwan-3321-split-history-20261124-*.csv.gz testdata/pine-site-taiwan-3321-capital-20261124.json \
     testdata/pine-site-taiwan-3321-adjusted-20261124.json testdata/pine-official-taiwan-3321-capital-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-lower-timeframes-20261124*.json testdata/pine-tv-taiwan-lower-timeframes-20261124-*.pine \
     testdata/pine-tv-taiwan-lower-timeframes-20261124-*.csv.gz testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz /testdata/
COPY testdata/pine-tv-taiwan-period-intrabars-20261125.json testdata/pine-tv-taiwan-period-intrabars-20261125-*.pine \
     testdata/pine-tv-taiwan-period-intrabars-20261125-*.csv.gz testdata/pine-tv-taiwan-closing-executions-20261125-*.pine \
     testdata/pine-site-taiwan-period-volume-20261125.json /testdata/
COPY testdata/pine-tv-taiwan-library-20261124.json testdata/pine-tv-taiwan-library-20261124-*.pine \
     testdata/pine-tv-taiwan-library-20261124-*.csv.gz testdata/pine-tv-library-TradingView-RelativeValue-4.pine \
     testdata/pine-tv-library-RelativeValue-3-source-lookup-20261125.json /testdata/
COPY testdata/pine-tv-library-TradingView-ta-14.pine testdata/pine-tv-taiwan-relative-v3-20261127* \
     testdata/pine-tv-taiwan-ta14-readout-20261127* testdata/pine-site-taiwan-ta14-20261127-before.json /testdata/
COPY testdata/pine-tv-taiwan-legend-na-20261127* testdata/pine-tv-taiwan-timeframe-seconds-20261127* /testdata/
COPY internal/httpapi/pine_libraries/RelativeValue-3-compat.pine /internal/httpapi/pine_libraries/
COPY testdata/pine-tv-taiwan-for-20261125.json testdata/pine-tv-taiwan-for-20261125-*.pine \
     testdata/pine-tv-taiwan-for-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-boolean-20261125.json testdata/pine-tv-taiwan-boolean-20261125-*.pine \
     testdata/pine-tv-taiwan-boolean-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-conditional-limits-20261125.json testdata/pine-tv-taiwan-conditional-limits-20261125-*.pine \
     testdata/pine-tv-taiwan-conditional-limits-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-close-oca-20261125.json testdata/pine-tv-taiwan-close-oca-20261125-*.pine \
     testdata/pine-tv-taiwan-close-oca-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-stop-limit-20261125.json testdata/pine-tv-taiwan-stop-limit-20261125-*.pine \
     testdata/pine-tv-taiwan-stop-limit-20261125-*.csv.gz /testdata/
COPY testdata/pine-tv-taiwan-legacy-stop-limit-20261125.json testdata/pine-tv-taiwan-legacy-stop-limit-20261125-*.pine \
     testdata/pine-tv-taiwan-legacy-stop-limit-20261125-*.csv.gz /testdata/
COPY testdata/pine-binance-btcusdt-oct19-warmup.csv testdata/pine-corpus-hashrate.json testdata/pine-tv-corporate-events.pine \
     testdata/pine-tv-request-arguments-20261123.json testdata/pine-tv-palette-merge-20261123.json \
     testdata/pine-tv-btcusdt-fx-20261124.json testdata/pine-tv-btcusdt-fx-20261124-*.csv \
     testdata/pine-tv-economic-20261124.json testdata/pine-tv-economic-20261124-*.csv.gz \
     testdata/pine-tv-policy-rates-iab-20261124.json testdata/pine-tv-policy-rates-iab-20261124-*.csv.gz \
     testdata/pine-tv-us-labor-iab-20261124.json testdata/pine-tv-us-labor-iab-20261124-*.csv.gz \
     testdata/pine-bls-alfred-20261124-*.csv.gz \
     testdata/pine-tv-tw-monthly-iab-20261124.json testdata/pine-tv-tw-monthly-iab-20261124-*.csv.gz \
     testdata/pine-dgbas-tw-monthly-20261124.json.gz \
     testdata/pine-tv-price-currency-20261124.json testdata/pine-tv-price-currency-20261124-*.csv \
     testdata/pine-tv-calendar-merge-20261124.json testdata/pine-tv-calendar-merge-20261124-*.csv \
     testdata/pine-tv-legacy-calendar-20261124.json testdata/pine-tv-legacy-calendar-20261124-*.csv \
     testdata/pine-tv-tsmc-cashflow-20261123.json testdata/pine-tv-tsmc-cashflow-20261123.csv \
     testdata/pine-tv-tsmc-fiscal-statements-20261124.json testdata/pine-tv-tsmc-fiscal-statements-20261124-*.csv \
     testdata/pine-tv-synthetic-charts-20261124.json testdata/pine-tv-synthetic-charts-20261124-*.csv \
     testdata/pine-tv-renko-modes-20261124.json testdata/pine-tv-renko-modes-20261124-*.csv.gz \
     testdata/pine-tv-price-sizes-20261124.json testdata/pine-tv-price-sizes-20261124-*.csv.gz \
     testdata/pine-tv-renko-parameters-20261124.json testdata/pine-tv-renko-parameters-20261124-*.csv.gz \
     testdata/pine-tv-legacy-request-budget-20261124.json testdata/pine-tv-legacy-request-budget-20261124-*.csv.gz \
     testdata/pine-tv-legacy-request-scopes-20261124.json testdata/pine-tv-legacy-request-scopes-20261124-*.csv.gz \
     testdata/pine-tv-legacy-loop-transfers-20261124.json testdata/pine-tv-legacy-loop-transfers-20261124-*.csv.gz \
     testdata/pine-tv-legacy-request-extraction-20261124.json testdata/pine-tv-legacy-request-extraction-20261124-*.csv.gz \
     testdata/pine-tv-request-tuples-20261124.json testdata/pine-tv-request-tuples-20261124-*.csv.gz \
     testdata/pine-tv-legacy-semantics-20261123.json testdata/pine-tv-legacy-semantics-20261123-v1.csv \
     testdata/pine-tv-legacy-semantics-20261123-v2-v3.csv testdata/pine-tv-legacy-semantics-20261123-v4.csv \
     testdata/pine-tv-monthly-start-20261123.json testdata/pine-tv-monthly-start-20261123-v1-v3.csv \
     testdata/pine-tv-monthly-start-20261123-v4.csv testdata/pine-tv-monthly-start-20261123-v5-v6.csv \
     testdata/pine-tv-tsmc-numeric-20261124.json testdata/pine-tv-tsmc-numeric-20261124-v1.csv testdata/pine-tv-tsmc-numeric-20261124-v2.csv \
     testdata/pine-tv-tsmc-numeric-20261124-v3.csv testdata/pine-tv-tsmc-numeric-20261124-v4.csv testdata/pine-tv-tsmc-numeric-20261124-v5.csv \
     testdata/pine-tv-tsmc-numeric-20261124-v6.csv testdata/pine-tv-tsmc-numeric-20261124-v5-random.csv testdata/pine-tv-tsmc-numeric-20261124-v6-random.csv \
     testdata/pine-tv-binance-numeric-limits-20261124.json testdata/pine-tv-binance-numeric-limits-20261124-v1.csv \
     testdata/pine-tv-binance-numeric-limits-20261124-v2.csv testdata/pine-tv-binance-numeric-limits-20261124-v3.csv \
     testdata/pine-tv-binance-numeric-limits-20261124-v4.csv testdata/pine-tv-binance-numeric-limits-20261124-v5.csv \
     testdata/pine-tv-binance-numeric-limits-20261124-v6.csv \
     testdata/pine-tv-btcusdt-realtime-20261123.json \
     testdata/pine-tv-btcusdt-realtime-20261123-v5-live.csv testdata/pine-tv-btcusdt-realtime-20261123-v5-reload.csv \
     testdata/pine-tv-btcusdt-realtime-20261123-v6-live.csv testdata/pine-tv-btcusdt-realtime-20261123-v6-reload.csv \
     testdata/pine-tv-btcusdt-live-broker-20261123.json testdata/pine-tv-btcusdt-live-broker-20261123-boundary.csv \
     testdata/pine-tv-btcusdt-live-broker-20261123-v5-live.csv testdata/pine-tv-btcusdt-live-broker-20261123-v5-reload.csv \
     testdata/pine-tv-btcusdt-live-broker-20261123-v6-live.csv testdata/pine-tv-btcusdt-live-broker-20261123-v6-reload.csv \
     testdata/pine-tv-btcusdt-fill-recalc-20261123.json testdata/pine-tv-btcusdt-fill-recalc-20261123-tape.csv \
     testdata/pine-tv-btcusdt-fill-recalc-20261123-v5-close-live.csv testdata/pine-tv-btcusdt-fill-recalc-20261123-v5-close-reload.csv \
     testdata/pine-tv-btcusdt-fill-recalc-20261123-v5-next-live.csv testdata/pine-tv-btcusdt-fill-recalc-20261123-v5-next-reload.csv \
     testdata/pine-tv-btcusdt-fill-recalc-20261123-v6-live.csv testdata/pine-tv-btcusdt-fill-recalc-20261123-v6-reload.csv \
     testdata/pine-tv-btcusdt-historical-fills-20261123.json testdata/pine-tv-btcusdt-historical-fills-20261123-boundaries.csv \
     testdata/pine-tv-btcusdt-historical-fills-20261123-v5-close.csv testdata/pine-tv-btcusdt-historical-fills-20261123-v5-next.csv \
     testdata/pine-tv-btcusdt-historical-fills-20261123-v6-close.csv testdata/pine-tv-btcusdt-historical-fills-20261123-v6-next.csv \
     testdata/pine-tv-btcusdt-historical-fills-20261123-window-v5.csv testdata/pine-tv-btcusdt-historical-fills-20261123-window-v6.csv \
     testdata/pine-tv-btcusdt-historical-fills-20261123-attach-v6.csv \
     testdata/pine-tv-company-events-20261123.json \
     testdata/pine-tv-company-events-20261123-v4-day.csv testdata/pine-tv-company-events-20261123-v4-hour.csv \
     testdata/pine-tv-company-events-20261123-v5-day.csv testdata/pine-tv-company-events-20261123-v5-hour.csv \
     testdata/pine-tv-company-events-20261123-v6-day.csv testdata/pine-tv-company-events-20261123-v6-hour.csv \
     testdata/pine-tv-tsmc-intraday-eps-20261123.json testdata/pine-tv-tsmc-intraday-eps-20261123-15m.csv \
     testdata/pine-tv-tsmc-intraday-eps-20261123-5m.csv testdata/pine-tv-tsmc-intraday-eps-20261123-1m.csv \
     testdata/pine-tv-tsmc-earnings-clock-20261124.json testdata/pine-tv-tsmc-earnings-clock-20261124-continuous.csv \
     testdata/pine-tv-tsmc-earnings-clock-20261124-exchange.csv \
     testdata/pine-tv-session-clocks-20261123.json testdata/pine-tv-session-clocks-20261123-v6-twse-60.csv testdata/pine-tv-session-clocks-20261123-v6-twse-5.csv \
     testdata/pine-tv-session-clocks-20261123-v5-twse-60.csv testdata/pine-tv-session-clocks-20261123-v5-twse-5.csv testdata/pine-tv-session-clocks-20261123-v5-binance-60.csv \
     testdata/pine-tv-session-clocks-20261123-v4-binance-60.csv testdata/pine-tv-session-clocks-20261123-v3-binance-60.csv \
     testdata/pine-tv-session-clocks-20261123-v2-binance-60.csv testdata/pine-tv-session-clocks-20261123-v1-binance-60.csv \
     testdata/pine-tv-intrabars-20261123.json testdata/pine-tv-intrabars-20261123-v6.csv testdata/pine-tv-intrabars-20261123-v5.csv \
     testdata/pine-tv-intrabars-20261123-v4.csv testdata/pine-tv-intrabars-20261123-v3.csv testdata/pine-tv-intrabars-20261123-v2.csv \
     testdata/pine-tv-intrabars-20261123-v1.csv testdata/pine-tv-intrabars-20261123-2m.csv testdata/pine-tv-intrabars-20261123-3m.csv \
     testdata/pine-tv-intrabar-gaps-20261123.json testdata/pine-tv-intrabar-gaps-20261123-v6.csv testdata/pine-tv-intrabar-gaps-20261123-v5.csv \
     testdata/pine-tv-intrabar-gaps-20261123-v4.csv testdata/pine-tv-intrabar-gaps-20261123-v3.csv testdata/pine-tv-intrabar-gaps-20261123-v2.csv \
     testdata/pine-tv-intrabar-gaps-20261123-v1.csv testdata/pine-tv-intrabar-gaps-20261123-invalid-v6.csv testdata/pine-tv-intrabar-gaps-20261123-invalid-v5.csv \
     testdata/pine-tv-btcusdt-intrabar-live-20261123.json testdata/pine-binance-intrabar-live-20261123.json \
     testdata/pine-tv-btcusdt-intrabar-boundary-v5-20261123.json testdata/pine-binance-btcusdt-intrabar-boundary-v5-20261123.json \
     testdata/pine-tv-btcusdt-intrabar-boundary-v5-20261123-live.csv testdata/pine-tv-btcusdt-intrabar-boundary-v5-20261123-reload.csv \
     testdata/pine-tv-btcusdt-intrabar-boundary-v6-20261123.json testdata/pine-binance-btcusdt-intrabar-boundary-v6-20261123.json \
     testdata/pine-tv-btcusdt-intrabar-boundary-v6-20261123-live.csv testdata/pine-tv-btcusdt-intrabar-boundary-v6-20261123-reload.csv \
     testdata/pine-tv-btcusdt-secondary-broker-v6-20261124.json testdata/pine-binance-btcusdt-secondary-broker-v6-20261124.json \
     testdata/pine-tv-btcusdt-secondary-broker-v6-20261124-live.csv testdata/pine-tv-btcusdt-secondary-broker-v6-20261124-reload.csv \
     testdata/pine-tv-btcusdt-fill-callback-v6-20261124.json testdata/pine-binance-btcusdt-fill-callback-v6-20261124.json \
     testdata/pine-tv-btcusdt-fill-callback-v6-20261124.pine testdata/pine-tv-btcusdt-fill-callback-v6-20261124-live.csv \
     testdata/pine-tv-btcusdt-conditional-orders-20261124.json testdata/pine-binance-btcusdt-conditional-orders-20261124.json \
     testdata/pine-tv-btcusdt-conditional-orders-20261124-v5.pine testdata/pine-tv-btcusdt-conditional-orders-20261124-v5.csv \
     testdata/pine-tv-btcusdt-conditional-orders-20261124-v6.pine testdata/pine-tv-btcusdt-conditional-orders-20261124-v6.csv \
     testdata/pine-tv-btcusdt-conditional-orders-20261124-magnifier-v6.pine \
     testdata/pine-tv-twse-2330-0958-20261123.json testdata/pine-binance-twse-0958-replay-20261123.json \
     testdata/pine-tv-twse-2330-0958-20261123-cross.csv testdata/pine-tv-twse-2330-0958-20261123-1m.csv \
     testdata/pine-tv-twse-2330-0958-20261123-2m.csv /testdata/
COPY internal/httpapi/pine_tsmc_earnings_releases.json internal/httpapi/pine_tsmc_earnings_observations.json \
     internal/httpapi/pine_tsmc_diluted_eps.json internal/httpapi/pine_tsmc_financial_eps.json internal/httpapi/pine_tsmc_filings.json internal/httpapi/pine_tsmc_diluted_share_bases.json \
     internal/httpapi/pine_mops_financial_filings.json internal/httpapi/pine_honhai_financial_notes.json \
     internal/httpapi/pine_issuer_financial_eps.json internal/httpapi/pine_issuer_share_basis.json internal/httpapi/pine_globalwafers_costs.json \
     internal/httpapi/pine_tsmc_common_shares.json internal/httpapi/pine_events.go internal/httpapi/pine_issuer_financial_eps.go \
     internal/httpapi/pine_financial_eps.go internal/httpapi/pine_fiscal_growth.go internal/httpapi/pine_fiscal_growth_test.go internal/httpapi/pine_tsmc_growth_revenue.json \
     internal/httpapi/pine_balance_sheet.go internal/httpapi/pine_balance_sheet_filings.json internal/httpapi/pine_cashflows.go internal/httpapi/pine_globalwafers_costs.go \
     internal/httpapi/pine_honhai_financial.go internal/httpapi/pine_balance_components.go internal/httpapi/pine_balance_components.json \
     internal/httpapi/pine_balance_ratios.go internal/httpapi/pine_balance_ratios_test.go internal/httpapi/pine_balance_sheets_test.go internal/httpapi/pine_lower_timeframes_test.go \
     internal/httpapi/pine_filed_source_test.go internal/httpapi/pine_quarterly_source_test.go \
     internal/httpapi/pine_half_year_balances.go internal/httpapi/pine_half_year_balances.json internal/httpapi/pine_half_year_balances_test.go \
     internal/httpapi/pine_half_year_sessions.json internal/httpapi/pine_half_year_sessions_test.go \
     internal/httpapi/pine_half_year_accounts.go internal/httpapi/pine_half_year_accounts.json internal/httpapi/pine_half_year_accounts_test.go internal/httpapi/pine_data_import.go internal/httpapi/pine_browser_test.go internal/httpapi/pine_adjusted_weeks_test.go \
     internal/httpapi/pine_profit_margins.go internal/httpapi/pine_profit_margins_test.go internal/httpapi/pine_revenue_costs_test.go internal/httpapi/pine_tsmc_income_expenses.json \
     internal/httpapi/pine_book_value.go internal/httpapi/pine_book_value_capital.json internal/httpapi/pine_book_value_test.go \
     internal/httpapi/pine_shareholder_disclosures.json internal/httpapi/pine_shareholders.go \
     internal/httpapi/pine_profile_share_disclosures.json internal/httpapi/pine_profile_shares.go internal/httpapi/pine_profile_shares_test.go internal/httpapi/market.go \
     internal/httpapi/pine_economic_tw_rate.json internal/httpapi/pine_economic_us_rate.json \
     internal/httpapi/pine_economic_us_monthly.json internal/httpapi/pine_economic_tw_monthly.json \
     internal/httpapi/pine_split_notices.json internal/httpapi/pine_twse_etf_splits.json \
     internal/httpapi/pine_twse_dividend_notices.json internal/httpapi/pine_dividend_revisions.json internal/httpapi/pine_share_dividends.json \
     internal/httpapi/pine_equity_actions.json internal/httpapi/pine_equity_revisions.json /internal/httpapi/
ARG WEB_BUILD_MODE=production
COPY reports/pine-v6-*.json /reports/
COPY testdata/pine-tv-taiwan-v6-* testdata/pine-site-taiwan-v6-* /testdata/
COPY testdata/pine-taiwan-v6-looks-20261206-verdicts.json /testdata/
COPY reports/pine-taiwan-v6-looks-legend.json /reports/
COPY scripts/pine-v6-probe.cjs scripts/pine-v6-logs.cjs scripts/pine-v6-reports.mjs scripts/pine-tv-capture.js scripts/pine-tv-ingest.mjs scripts/pine-taiwan-v6-realtime.cjs /scripts/
# The Rust Pine engine's source is part of the engine's source offer.
COPY pine-rs/ /pine-rs/
COPY --from=pine-zones /pine-rs/pine-vm/src/zones.txt /pine-rs/pine-vm/src/zones.txt
# The Pine script notification service runs the Pine engine on the server
# whatever the pages offer: the engine's server files are built apart from the
# web build, and a web build without the Pine workspace still carries the
# engine's source and licences.
COPY --from=pine-rust /src/target/wasm32-unknown-unknown/wasm/pine_wasm.wasm /pine-engine.wasm
RUN PINE_SERVER_OFFER=1 PINE_ENGINE_WASM=/pine-engine.wasm npm run build -- --mode "${WEB_BUILD_MODE}" && node scripts/precompress.mjs dist
RUN node --experimental-strip-types scripts/pine-server-build.mjs /src/pine-server

FROM golang:1.27.3-bookworm AS backend
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/twstock ./cmd/twstock

FROM backend AS tests
COPY testdata ./testdata
ENV TEST_WORKBOOK=/src/testdata/sop.xlsx
CMD ["go","test","./...","-count=1"]

FROM debian:bookworm-slim AS runtime
# pdftotext reads the notes by function from the financial report PDFs.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
COPY --from=backend /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
WORKDIR /app
RUN mkdir -p /var/lib/twstock && chown 10001:10001 /var/lib/twstock
COPY --from=backend /out/twstock /app/twstock
COPY --from=frontend /src/dist /app/web/dist
# The Pine Screener runs the Pine engine in Node (web builds with Pine only).
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
# The Pine script notifications run it from here in every build.
COPY --from=frontend /src/pine-server /app/pine
# It calculates them when an administrator chooses it (設定 › 腳本通知引擎).
COPY --from=pine-rust /src/target/release/pine-host /app/pine/pine-host
USER 10001:10001
ENV DATA_DIR=/var/lib/twstock WEB_DIR=/app/web/dist PINE_DIR=/app/pine
EXPOSE 8080
ENTRYPOINT ["/app/twstock"]
CMD ["api"]

