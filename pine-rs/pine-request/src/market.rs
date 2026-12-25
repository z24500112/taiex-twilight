// SPDX-License-Identifier: AGPL-3.0-only

//! Where the bars and the symbols of the requests come from
//! (`DESIGN-M3.md` §M7.3): the host over its protocol, a test over a
//! synthetic market.

use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use crate::footprint::{FootprintBar, FootprintRange};

use pine_vm::{BarData, SessionYear, SymInfo, Value};

use crate::data::Events;

/// What a request asks of a dataset: the bars whose open time lies in
/// `[from, to]`, the last `limit` of them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Range {
    pub from: Option<f64>,
    pub to: f64,
    pub limit: Option<u32>,
}

/// Answers the reads of a run. A read blocks until it is answered.
pub trait RequestProvider {
    /// The bars of a ticker, `timeframe` as the script writes it.
    fn bars(
        &self,
        ticker: &str,
        timeframe: &str,
        range: &Range,
    ) -> Result<Rc<BarData>, ProviderError>;

    /// The days of a year of the exchange's calendar.
    fn calendar(&self, year: i64) -> Result<Rc<SessionYear>, ProviderError>;

    /// A dataset of `request.financial()` and its like: the kind, the symbol, the
    /// field, and the period where the kind has one.
    fn events(&self, query: &[&str]) -> Result<Events, ProviderError>;

    /// The days of a series of `request.seed()`, and when each was known.
    fn seed(&self, source: &str, symbol: &str) -> Result<(BarData, Vec<f64>), ProviderError>;

    /// The volume at each price of the bars of a range, for
    /// `request.footprint()`: of those that have one.
    fn footprints(
        &self,
        _symbol: &str,
        _timeframe: &str,
        _range: &FootprintRange,
    ) -> Result<Vec<FootprintBar>, ProviderError> {
        Err(ProviderError::new("no footprints"))
    }

    /// How long the reads took so far.
    fn spent(&self) -> Duration {
        Duration::ZERO
    }

    /// `symbolInfo` of another ticker than the chart's.
    fn symbol(&self, ticker: &str) -> Result<Rc<SymbolInfo>, ProviderError>;
}

/// A read that failed: the host's text, and its status (404: there is no
/// such symbol).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderError {
    pub message: String,
    pub status: Option<u16>,
}

impl ProviderError {
    pub fn new(message: impl Into<String>) -> ProviderError {
        ProviderError {
            message: message.into(),
            status: None,
        }
    }
}

/// The fields of a symbol as the host sends them (`syminfo.*`).
#[derive(Debug, Clone, Default)]
pub struct SymbolInfo {
    pub fields: HashMap<String, Value>,
}

impl SymbolInfo {
    pub fn get(&self, field: &str) -> Option<Value> {
        self.fields.get(field).cloned()
    }

    /// The symbol with another value of a field.
    pub fn with(&self, field: &str, value: Value) -> SymbolInfo {
        let mut fields = self.fields.clone();
        fields.insert(field.to_string(), value);
        SymbolInfo { fields }
    }

    fn number(&self, field: &str) -> Option<f64> {
        self.fields.get(field).and_then(Value::as_num)
    }

    pub fn text(&self, field: &str) -> Option<&str> {
        match self.fields.get(field) {
            Some(Value::Str(s)) => Some(s.as_str()),
            _ => None,
        }
    }

    /// `syminfo.mintick` and friends (`format.mintick`), the time zone and
    /// the session, on bars of `timeframe`. `session`: the chart's
    /// (`regular`, `extended`).
    pub fn quotation(&self, timeframe: &str, session: Option<&str>) -> SymInfo {
        // `info.exchangeHours`.
        let hours = match session {
            Some("extended") => self.text("session_extended").or(self.text("session")),
            _ => self.text("session"),
        };
        SymInfo {
            mintick: self.number("mintick"),
            minmove: self.number("minmove"),
            pricescale: self.number("pricescale"),
            timezone: self.text("timezone").map(Rc::from),
            timeframe: Rc::from(timeframe),
            overnight: hours.and_then(pine_std::environment::overnight),
            delayed_feed: self
                .text("tickerid")
                .is_some_and(|t| t.starts_with("TWSE_DLY:")),
            hours: hours.map(Rc::from),
            crypto: self.text("type") == Some("crypto"),
            pointvalue: self.number("pointvalue"),
            mincontract: self.number("mincontract"),
            currency: self.text("currency").map(Rc::from),
            taiwan: false,
        }
    }
}
