// SPDX-License-Identifier: AGPL-3.0-only

//! `indicator(timeframe = "W", timeframe_gaps = …)`: the script runs on the bars
//! of that timeframe in the place of the chart's, and what it plots is put on
//! the chart's bars afterwards (`web/src/pine-study-timeframe.ts`, DESIGN.md
//! §1.18).

use pine_draw::model::Dialog;
use pine_std::timeframe::parse;
use pine_vm::ir::{Declaration, Setting};
use pine_vm::plots::{PlotEntry, PlotKind, PlotPoint, PlotStore, PointOptions};
use pine_vm::{Bar, BarData, Value};

/// The dialog's value of a setting the site shows as an input (`@pine/<name>`), else
/// that of a saved property.
pub fn setting<'a>(decl: &Declaration, dialog: &'a Dialog, name: &str) -> Option<&'a Value> {
    let own = |key: &str| key.trim_start_matches('@') == format!("pine/{name}");
    let input = decl
        .inputs
        .iter()
        .find(|i| i.names.is_empty() && own(&i.key));
    let of = |list: &'a [(String, Value)], key: &str| {
        let found = list.iter().find(|(k, _)| k == key).map(|(_, v)| v);
        found.filter(|v| !matches!(v, Value::Null | Value::Undef))
    };
    let given = input.and_then(|i| of(&dialog.inputs, &i.key));
    given.or_else(|| of(&dialog.props, name))
}

/// The timeframe a script declares, where it is not the chart's.
pub struct Study {
    pub timeframe: String,
    gaps: bool,
}

impl Study {
    /// `studyTimeframeSettings`: the dialog's values in the place of the declared.
    pub fn of(decl: &Declaration, chart: &str, dialog: &Dialog) -> Result<Option<Study>, String> {
        let Some(Setting::Str(frame)) = decl.setting("timeframe") else {
            return Ok(None);
        };
        let gaps = decl.setting("timeframe_gaps");
        let frame = match setting(decl, dialog, "timeframe") {
            None => frame.as_str(),
            Some(Value::Str(frame)) => frame.as_str(),
            Some(_) => return Err("timeframe 週期無效".into()),
        };
        let gaps = match setting(decl, dialog, "timeframe_gaps").filter(|_| gaps.is_some()) {
            None => !matches!(gaps, Some(Setting::Bool(false))),
            Some(Value::Bool(gaps)) => *gaps,
            Some(_) => return Err("timeframe_gaps 必須是布林值".into()),
        };
        let name = |text: &str| parse(text).map(|t| t.name());
        if frame.is_empty() || name(frame) == name(chart) {
            return Ok(None);
        }
        Ok(Some(Study {
            timeframe: frame.to_string(),
            gaps,
        }))
    }

    /// `fetchStudyBars`: up to where, of the last bar of the chart, and how many.
    pub fn range(last: &Bar) -> (f64, u32) {
        let to = match last.close_time.is_nan() {
            true => last.time,
            false => last.close_time - 1.0,
        };
        (to, 32_000)
    }

    /// `studyOutputIndexes`: for each bar of the chart the finished bar of the script
    /// whose values it shows. The last one of a `live` chart shows the bar that is still
    /// forming, unless the script waits for its close.
    fn places(&self, chart: &[Bar], own: &BarData, frame: &str, live: bool) -> Vec<Option<usize>> {
        let (length, step) = (duration(frame), duration(&self.timeframe));
        let lower = step < length;
        let close = |b: &Bar, length: f64| match b.close_time.is_nan() {
            true => b.time + length,
            false => b.close_time,
        };
        let mut next = 0;
        let mut places: Vec<Option<usize>> = chart
            .iter()
            .map(|bar| {
                let end = close(bar, length);
                while next < own.bars.len()
                    && !own.forming(next)
                    && close(&own.bars[next], step) <= end
                {
                    next += 1;
                }
                let last = next.checked_sub(1)?;
                let shown = !(lower || self.gaps) || close(&own.bars[last], step) > bar.time;
                shown.then_some(last)
            })
            .collect();
        if let (true, Some(bar), Some(place)) = (
            live && (lower || !self.gaps),
            chart.last(),
            places.last_mut(),
        ) {
            let developing = own.bars.get(next).filter(|_| own.forming(next));
            if developing.is_some_and(|b| b.time < close(bar, length)) {
                *place = Some(next);
            }
        }
        places
    }

    /// `studyPlotAlignment`: the plots with a point for every bar of the chart.
    /// The lines of `hline()` keep those they have; where a `fill()` shows them,
    /// points past the chart's last are moved behind it (`future`).
    pub fn align(
        &self,
        plots: &PlotStore,
        chart: &[Bar],
        own: &BarData,
        frame: &str,
        live: bool,
        future: &dyn Fn(usize) -> f64,
    ) -> PlotStore {
        let places = self.places(chart, own, frame, live);
        let mut out = PlotStore::default();
        for entry in plots.ordered() {
            // `aR` takes the offset of the last point ahead of this.
            let last = entry.data.last().and_then(|p| p.options.get("offset"));
            let last = last.filter(|v| !matches!(v, Value::Undef)).cloned();
            let mut options = entry.options.clone();
            if let Some(offset) = &last {
                options.retain(|(name, _)| *name != "offset");
                options.push(("offset", offset.clone()));
            }
            let data = match entry.kind {
                PlotKind::Hline => {
                    let mut data = entry.data.clone();
                    let filled = plots.ordered().into_iter().any(|p| {
                        [&p.plot1, &p.plot2]
                            .into_iter()
                            .flatten()
                            .any(|k| **k == *entry.key)
                    });
                    if filled {
                        for (p, i) in data.iter_mut().skip(chart.len()).zip(1..) {
                            p.time = future(i);
                        }
                    }
                    data
                }
                _ => aligned(entry, chart, own, &places),
            };
            out.insert(PlotEntry {
                key: entry.key.clone(),
                title: entry.title.clone(),
                callsite: entry.callsite.clone(),
                kind: entry.kind,
                options,
                data,
                plot1: entry.plot1.clone(),
                plot2: entry.plot2.clone(),
            });
        }
        out
    }
}

fn aligned(
    entry: &PlotEntry,
    chart: &[Bar],
    own: &BarData,
    places: &[Option<usize>],
) -> Vec<PlotPoint> {
    let point = |time: f64| {
        let after = entry.data.partition_point(|p| p.time <= time);
        after
            .checked_sub(1)
            .map(|i| &entry.data[i])
            .filter(|p| p.time == time)
    };
    chart
        .iter()
        .zip(places)
        .map(
            |(bar, place)| match place.and_then(|i| point(own.bars[i].time)) {
                Some(p) => PlotPoint {
                    time: bar.time,
                    ..p.clone()
                },
                None => PlotPoint {
                    time: bar.time,
                    value: Value::Null,
                    options: PointOptions::Undefined,
                },
            },
        )
        .collect()
}

/// `duration`, in milliseconds.
fn duration(frame: &str) -> f64 {
    let Some(t) = parse(frame) else {
        return f64::NAN;
    };
    let unit = match t.unit {
        "" => 60.0,
        "S" => 1.0,
        "D" => 86_400.0,
        "W" => 604_800.0,
        "M" => 2_628_003.0,
        _ => 0.0,
    };
    f64::from(t.multiplier) * unit * 1000.0
}
