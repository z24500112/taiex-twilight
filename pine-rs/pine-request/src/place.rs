// SPDX-License-Identifier: AGPL-3.0-only

//! Which requested bar a bar of the caller gets (`DESIGN-M3.md` §M3.1), and
//! the value there.

use std::cell::RefCell;
use std::rc::Rc;

use pine_std::timeframe::Timeframe;
use pine_vm::calendar::{self, Zone};
use pine_vm::{BarData, Captured, RunError, SecurityCall, State, Value, Vm};

use crate::align::{price_span, At, Cursor, Span};
use crate::{periods, unsupported, Caller, Dataset, Range};

/// Where a site's values come from.
pub enum Values<'e> {
    /// The slice's capture, one value a bar.
    Captured(Captured),
    /// The slice's run, which goes on with the caller's.
    Going(Rc<RefCell<Going<'e>>>),
    /// Candle columns (§M1.4).
    Columns {
        bars: Rc<BarData>,
        columns: Vec<Column>,
        tuple: bool,
    },
    /// No such symbol, which the call ignores: na.
    Missing(Option<Rc<str>>),
}

/// A request's run that goes on.
pub struct Going<'e> {
    pub vm: Vm<'e>,
    /// The caller's when it last did ([`Caller::version`]).
    pub version: u32,
    /// Up to when there was data then ([`Caller::now`]).
    pub now: f64,
}

/// A value read without a script.
#[derive(Clone)]
pub enum Column {
    Price(pine_vm::BuiltinSeries, u32),
    /// A field of the symbol, on every bar.
    Fixed(Value),
}

/// How a bar finds its requested bar (§M3.1).
pub enum Place {
    /// The caller's own bars, but for the first few.
    Same {
        ahead: usize,
    },
    Of(Lined),
    /// Every bar within the caller's (`request.security_lower_tf()`).
    Within(Within),
    /// The bars of `request.seed()`, by when each and all before it were known.
    Known(Rc<Dataset>),
}

/// The bars of a dataset within each of the caller's.
pub struct Within {
    dataset: Rc<Dataset>,
    cursor: Cursor,
    /// By their close; else by their opening: they are as long as the caller's.
    lower: bool,
    /// Bars of a price chart, which finished bars find by their close.
    spans: bool,
    /// Renko bricks of a day's candles, on a chart of days or not.
    bricks: Option<bool>,
}

/// The bars of a dataset lined up with the caller's.
pub struct Lined {
    dataset: Rc<Dataset>,
    cursor: Cursor,
    lookahead: bool,
    gaps: bool,
    rule: Rule,
    /// Financial data in a script with a `calc_bars_count`: the chart's first
    /// bar gets the value there is, gaps or not (`stockMergeGaps`).
    first_filled: bool,
}

enum Rule {
    /// `calendar_child`: daily bars in a week or a month of Taiwan.
    Lower { calendar_child: bool },
    /// A bar that is not shorter than the caller's.
    Higher {
        /// The bars of a price chart (§M3.4 a).
        spans: bool,
        /// Days of `ECONOMICS:`, without lookahead: the same rule, but for the
        /// caller's first bar.
        economic: bool,
        edges: Option<Edges>,
        calendar: Option<Calendar>,
    },
}

/// What a request with gaps gives besides what falls in the bar (§M3.4 b, c).
struct Edges {
    /// On the first bar of a script with a `calc_bars_count`: the latest value.
    first: bool,
    /// On a bar behind a hole in the caller's bars: a value of the hole.
    hole: bool,
}

/// Lookahead by calendar (§M3.4 d).
enum Calendar {
    /// A bar of several days, with gaps: on the first of the caller's bars that
    /// closes after it opened.
    Days,
    /// The caller's day, or the day its week opens on, in the periods of the
    /// dataset.
    Periods {
        zone: Zone,
        by_week_open: bool,
        cursor: Cursor,
    },
}

fn once(tf: Timeframe, unit: &str) -> bool {
    tf.unit == unit && tf.multiplier == 1
}

impl<'e> Caller<'e> {
    /// Which rule finds the bars of a dataset. `lower`: they are shorter than
    /// the caller's.
    pub(crate) fn place(
        &self,
        call: &SecurityCall<'_, 'e>,
        dataset: &Rc<Dataset>,
        own: Timeframe,
        lower: bool,
    ) -> Result<Place, RunError> {
        let (lookahead, gaps) = (call.flags.lookahead, call.flags.gaps);
        let source = dataset.frame;
        let (mine, theirs) = (&self.ticker.taiwan, &dataset.ticker.taiwan);
        let both = mine.is_some() && theirs.is_some();
        let rule = if lower {
            // `usesTaiwanCalendarChild`.
            Rule::Lower {
                calendar_child: matches!(own.unit, "W" | "M") && once(source, "D") && both,
            }
        } else {
            // `crossTaiwanStocks`: by the code, whatever the market.
            let code = |t: &Option<String>| {
                let code = t.as_deref().and_then(|t| t.split_once(':'));
                code.map(|(_, code)| code.to_string())
            };
            let cross = both && code(mine) != code(theirs);
            let minutes = own.unit.is_empty();
            let day_of = minutes && once(source, "D");
            let week_of = !lookahead && (minutes || once(own, "D")) && once(source, "W");
            let edges = Edges {
                first: !self.nested()
                    && self.env.chart.declared > 0.0
                    && (cross || !lookahead && both),
                hole: (!lookahead || !matches!(own.unit, "D" | "W" | "M"))
                    && (cross || mine.is_some() && mine == theirs && (day_of || week_of)),
            };
            let ticker = dataset.ticker.text.to_uppercase();
            Rule::Higher {
                spans: dataset.ticker.settings.chart.price_spans(),
                economic: !lookahead && once(source, "D") && ticker.starts_with("ECONOMICS:"),
                edges: (gaps && (edges.first || edges.hole)).then_some(edges),
                calendar: match lookahead {
                    true => self.calendar_of(dataset, own, gaps)?,
                    false => None,
                },
            }
        };
        Ok(Place::Of(Lined {
            dataset: Rc::clone(dataset),
            cursor: Cursor::default(),
            lookahead,
            gaps,
            rule,
            first_filled: !self.nested()
                && self.env.chart.declared > 0.0
                && matches!(dataset.ticker.text.get(..5), Some(p) if p.eq_ignore_ascii_case("FUND:")),
        }))
    }

    /// `calendarLookaheadIndex`, `createDailyLookahead`.
    fn calendar_of(
        &self,
        dataset: &Rc<Dataset>,
        own: Timeframe,
        gaps: bool,
    ) -> Result<Option<Calendar>, RunError> {
        let source = dataset.frame;
        let zones = [&self.info, &dataset.info].map(|i| i.text("timezone").unwrap_or(""));
        let taipei = zones == ["Asia/Taipei"; 2];
        if gaps && taipei && source.unit == "D" && source.multiplier > 1 {
            return Ok(Some(Calendar::Days));
        }
        let by_week_open = taipei && once(own, "W") && once(source, "M");
        let periods = (by_week_open || once(own, "D"))
            && (matches!(source.unit, "W" | "M") || once(source, "D"));
        if !periods {
            return Ok(None);
        }
        let [zone, source_zone] = zones.map(calendar::zone);
        if matches!(zone, Zone::Unknown) || dataset.keys(source_zone).is_err() {
            return Err(unsupported("the calendar of this time zone"));
        }
        Ok(Some(Calendar::Periods {
            zone,
            by_week_open,
            cursor: Cursor::default(),
        }))
    }
}

impl Dataset {
    /// The key of each bar: the exchange day its close falls on, for weeks
    /// and months the last day of its period.
    fn keys(&self, zone: Zone) -> Result<Option<&[i64]>, ()> {
        if self.keys.get().is_none() {
            let mut keys = Some(Vec::with_capacity(self.bars.len()));
            for bar in &self.bars.bars {
                match (
                    periods::exchange_day(bar.close_time - 1.0, zone)?,
                    &mut keys,
                ) {
                    (Some(day), Some(keys)) => keys.push(self.key(day)),
                    _ => keys = None,
                }
            }
            let _ = self.keys.set(keys);
        }
        Ok(self.keys.get().and_then(Option::as_deref))
    }

    fn key(&self, day: i64) -> i64 {
        if self.frame.unit == "D" {
            day
        } else {
            periods::period_end(day, self.frame)
        }
    }
}

/// The caller's bar and the one before it.
pub fn at(chart: &State) -> At {
    let span = |i: usize| {
        let bar = &chart.bars.bars[i];
        Span {
            open: bar.time,
            close: bar.close_time,
        }
    };
    At {
        bar: span(chart.idx),
        previous: chart.idx.checked_sub(1).map(span),
        live: chart.realtime(),
        updated: chart.developing(),
    }
}

impl Place {
    /// The requested bar of the caller's bar.
    pub fn index(&self, chart: &State) -> Result<Option<usize>, RunError> {
        match self {
            Place::Same { ahead } => Ok(chart.idx.checked_sub(*ahead)),
            Place::Of(lined) => lined.index(at(chart)),
            // `installSeedMerge`: what became known since the bar before closed.
            Place::Known(d) => {
                let known = d.known.as_deref().unwrap_or(&[]);
                let At { bar, previous, .. } = at(chart);
                let start = previous.map_or(bar.open, |p| p.close);
                let last = known.partition_point(|t| *t < bar.close).checked_sub(1);
                Ok(last.filter(|i| known[*i] >= start))
            }
            Place::Within(_) => Ok(None),
        }
    }

    /// The requested bars within the caller's bar.
    pub fn within(&self, chart: &State) -> Vec<usize> {
        match self {
            Place::Same { ahead } => chart.idx.checked_sub(*ahead).into_iter().collect(),
            Place::Of(_) | Place::Known(_) => Vec::new(),
            Place::Within(w) => w.indexes(at(chart)),
        }
    }

    /// Whether a value is given once only (`_prevIdx`): one with gaps, of bars
    /// that are not shorter than the caller's.
    pub fn once(&self) -> bool {
        matches!(self, Place::Of(l) if l.gaps && matches!(l.rule, Rule::Higher { .. }))
    }

    /// `stockFirstIntrabarOutsideWindow`: with lookahead the first intrabar of
    /// a limited window was chosen, although the bar ahead of it, which is not
    /// in the window, closed in the caller's bar too (R18).
    pub(crate) fn outside_window(
        &self,
        caller: &Caller<'_>,
        chart: &State,
    ) -> Result<bool, RunError> {
        let env = caller.env;
        let Place::Of(Lined {
            dataset: d,
            lookahead: true,
            rule: Rule::Lower { .. },
            ..
        }) = self
        else {
            return Ok(false);
        };
        let bar = &chart.bars.bars[chart.idx];
        let first = d.bars.bars[0].time;
        if first <= bar.time || d.ticker.settings.chart.price_spans() {
            return Ok(false);
        }
        if d.earlier.get().is_none() {
            let range = Range {
                from: None,
                to: first - 1.0,
                limit: Some(1),
            };
            let bars = match &d.source {
                _ if d.ticker.settings.currency.is_some() => {
                    let (bars, _) =
                        caller.quoted(chart, &d.ticker, &d.timeframe, d.frame, range, false)?;
                    bars
                }
                Some(source) => source.part(&range),
                None if env.is_chart(&d.ticker.text, &d.timeframe) => Rc::clone(&d.bars),
                None => env
                    .provider
                    .bars(&d.ticker.text, &d.timeframe, &range)
                    .map_err(|e| RunError::new(e.message))?,
            };
            let _ = d.earlier.set(bars.bars.last().map(|b| b.close_time));
        }
        let close = d.earlier.get().copied().flatten();
        Ok(close.is_some_and(|c| c > bar.time && c <= bar.close_time))
    }
}

impl Within {
    /// `lower`: they are shorter than the caller's bars.
    pub(crate) fn new(dataset: &Rc<Dataset>, own: Timeframe, lower: bool) -> Within {
        let chart = &dataset.ticker.settings.chart;
        Within {
            dataset: Rc::clone(dataset),
            cursor: Cursor::default(),
            lower,
            spans: chart.price_spans(),
            bricks: (chart.is_renko() && once(dataset.frame, "D")).then(|| once(own, "D")),
        }
    }

    fn indexes(&self, at: At) -> Vec<usize> {
        let (bars, bar) = (&self.dataset.bars, at.bar);
        let spans = self.spans && !at.live;
        if !self.lower && !spans {
            let opens = |i: &usize| (bar.open..bar.close).contains(&bars.bars[*i].time);
            let open = |i: &usize| {
                let close = bars.bars[*i].close_time;
                opens(i) && (close.is_nan() || close > bar.open)
            };
            return (0..bars.len()).filter(open).collect();
        }
        let (mut from, to) = self.cursor.within(bars, self.dataset.sorted, bar);
        // `stockFirstDailyRenkoIntrabar`: the bricks of a candle but the last;
        // on another chart those of its opening day.
        match self.bricks.filter(|_| spans) {
            Some(true) => from = from.max(to.saturating_sub(1)),
            Some(false) => {
                let candle = |i: usize| bars.bars[i].time - bars.place_in_candle(i);
                while from + 1 < to && candle(from + 1) == bar.open {
                    from += 1;
                }
            }
            None => {}
        }
        (from..to).collect()
    }
}

impl Lined {
    fn index(&self, at: At) -> Result<Option<usize>, RunError> {
        let Lined {
            dataset: d,
            cursor,
            lookahead,
            gaps,
            rule,
            first_filled,
        } = self;
        let filled = *first_filled && at.previous.is_none() && !at.live;
        let (lookahead, gaps) = (*lookahead, *gaps && !filled);
        let (spans, economic, edges, calendar) = match rule {
            Rule::Lower { calendar_child } => {
                return Ok(cursor.lower(&d.bars, d.sorted, at, lookahead, gaps, *calendar_child))
            }
            Rule::Higher {
                spans,
                economic,
                edges,
                calendar,
            } => (*spans, *economic, edges, calendar),
        };
        // `stockPriceSpanIndex`, of finished bars.
        if (spans || economic) && !at.live {
            let close = at.previous.map(|p| p.close);
            let gaps = gaps && (!economic || close.is_some());
            return Ok(price_span(&d.bars, at.bar, close, lookahead, gaps));
        }
        if let Some(edges) = edges.as_ref().filter(|_| !at.live) {
            match at.previous {
                None if edges.first => {
                    return Ok(price_span(&d.bars, at.bar, None, lookahead, false))
                }
                Some(p) if edges.hole && p.close < at.bar.open => {
                    let bar = Span {
                        open: if lookahead { p.close } else { at.bar.open },
                        close: at.bar.close,
                    };
                    return Ok(price_span(&d.bars, bar, Some(p.close), lookahead, true));
                }
                _ => {}
            }
        }
        if let Some(calendar) = calendar.as_ref().filter(|_| !at.updated) {
            if let Some(found) = calendar.index(d, at, gaps)? {
                return Ok(found);
            }
        }
        Ok(cursor.higher(&d.bars, d.sorted, at, lookahead, gaps))
    }
}

impl Calendar {
    /// The bar, or none; `None`: the calendar does not decide.
    #[allow(clippy::option_option)]
    fn index(&self, d: &Dataset, at: At, gaps: bool) -> Result<Option<Option<usize>>, RunError> {
        let (zone, by_week_open, cursor) = match self {
            Calendar::Days => {
                let bar = Span {
                    open: at.previous.map_or(at.bar.open, |p| p.close),
                    close: at.bar.close,
                };
                return Ok(Some(price_span(&d.bars, bar, None, true, true)));
            }
            Calendar::Periods {
                zone,
                by_week_open,
                cursor,
            } => (*zone, *by_week_open, cursor),
        };
        if d.bars.is_empty() {
            return Ok(Some(None));
        }
        // The week's opening counts for a month, else the bar's close; an
        // instant on the boundary is the day before's.
        let day = |span: Span| {
            let stamp = match by_week_open {
                true => span.open,
                false => span.close - 1.0,
            };
            periods::exchange_day(stamp, zone)
                .map_err(|()| unsupported("the calendar of this time zone"))
        };
        if let (Some(today), Some(keys)) = (day(at.bar)?, d.keys.get().and_then(Option::as_deref)) {
            let target = d.key(today);
            let index = cursor.calendar(keys, d.sorted, target);
            if !gaps {
                return Ok(Some(index));
            }
            if index.is_none_or(|i| keys[i] != target) {
                return Ok(Some(None));
            }
            // The first of the caller's bars in the period. Where its history
            // begins within one, only the period's opening can tell.
            let before = match at.previous.filter(|_| d.frame.unit != "D") {
                Some(p) => day(p)?.map(|p| d.key(p)),
                None => None,
            };
            match before {
                _ if d.frame.unit == "D" => return Ok(Some(index)),
                Some(before) => return Ok(Some(index.filter(|_| before != target))),
                None if d.key(today - 1) != target => return Ok(Some(index)),
                None => {}
            }
        }
        if !by_week_open {
            return Ok(None);
        }
        let opening = Span {
            open: at.bar.open,
            close: at.bar.open + 1.0,
        };
        Ok(Some(price_span(&d.bars, opening, None, true, gaps)))
    }
}

impl Values<'_> {
    /// There is no requested bar.
    pub fn is_empty(&self) -> bool {
        match self {
            Values::Captured(c) => c.is_empty(),
            Values::Going(g) => g.borrow().vm.captured().is_empty(),
            Values::Columns { bars, .. } => bars.is_empty(),
            Values::Missing(_) => true,
        }
    }

    pub fn get(&self, index: usize) -> Value {
        match self {
            Values::Captured(c) => c.get(index),
            Values::Going(g) => g.borrow().vm.captured().get(index),
            Values::Missing(_) => Value::NA,
            Values::Columns {
                bars,
                columns,
                tuple,
            } => {
                let at = |column: &Column| match column {
                    Column::Fixed(value) => value.clone(),
                    Column::Price(series, back) => {
                        Value::Num(match index.checked_sub(*back as usize) {
                            Some(i) => bars.series(*series, i),
                            None => f64::NAN,
                        })
                    }
                };
                if *tuple {
                    Value::Tuple(columns.iter().map(at).collect())
                } else {
                    at(&columns[0])
                }
            }
        }
    }
}
