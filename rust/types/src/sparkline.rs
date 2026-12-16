//! Batch mark-price history returned by `GET /v1/markets/sparklines`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::candles::Timeframe;

/// Maximum number of symbols per request, including duplicates.
pub const MAX_SPARKLINE_SYMBOLS: usize = 500;

/// One UTC half-hour bucket, as (start time in Unix milliseconds, mark close).
pub type MarketSparklinePoint = (u64, f64);

/// Only `Ok` carries points. Unknown future statuses leave other markets
/// usable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarketSparklineStatus {
    Ok,
    Empty,
    UnknownMarket,
    Stale,
    Unavailable,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketSparklineSeries {
    pub symbol: String,
    pub status: MarketSparklineStatus,
    /// Inclusive start of the requested window, if the market is known.
    pub from_ms: Option<u64>,
    /// Oldest first. The last close can change during the current half hour.
    pub points: Vec<MarketSparklinePoint>,
}

impl<'de> Deserialize<'de> for MarketSparklineSeries {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::{Error, IntoDeserializer};

        #[derive(Deserialize)]
        struct Row {
            symbol: String,
            status: String,
            #[serde(flatten)]
            data: serde_json::Value,
        }

        #[derive(Deserialize)]
        struct Data {
            #[serde(rename = "fromMs", deserialize_with = "Option::deserialize")]
            from_ms: Option<u64>,
            points: Vec<MarketSparklinePoint>,
        }

        let Row {
            symbol,
            status,
            data,
        } = Row::deserialize(deserializer)?;
        let symbol = symbol.trim();
        if symbol.is_empty() || symbol.contains([',', '\0']) || status.is_empty() {
            return Err(D::Error::custom("invalid sparkline symbol or status"));
        }
        let status = MarketSparklineStatus::deserialize(status.into_deserializer())?;
        // A future status can change the shape of the rest of the row.
        let (from_ms, points) = if status == MarketSparklineStatus::Unknown {
            (None, Vec::new())
        } else {
            let Data { from_ms, points } =
                serde_json::from_value(data).map_err(D::Error::custom)?;
            if status == MarketSparklineStatus::Ok {
                if from_ms.is_none() || !(1..=48).contains(&points.len()) {
                    return Err(D::Error::custom(
                        "expected a start time and 1 to 48 sparkline points",
                    ));
                }
            } else if !points.is_empty() {
                return Err(D::Error::custom("only ok sparklines can carry points"));
            }
            (from_ms, points)
        };
        Ok(Self {
            symbol: symbol.to_owned(),
            status,
            from_ms,
            points,
        })
    }
}

/// A 24-hour snapshot in first-requested order, with duplicate markets removed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "WireResponse")]
pub struct MarketSparklinesResponse {
    pub window: String,
    pub timeframe: Timeframe,
    /// Exclusive upper bound for all bucket starts, in Unix milliseconds.
    pub to_ms: u64,
    pub series: Vec<MarketSparklineSeries>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireResponse {
    window: String,
    timeframe: Timeframe,
    to_ms: u64,
    series: Vec<MarketSparklineSeries>,
}

impl TryFrom<WireResponse> for MarketSparklinesResponse {
    type Error = &'static str;

    fn try_from(response: WireResponse) -> Result<Self, Self::Error> {
        let WireResponse {
            window,
            timeframe,
            to_ms,
            series,
        } = response;
        if window != "24h" || timeframe != Timeframe::Minute30 {
            return Err("expected a 24h sparkline window with 30m buckets");
        }
        if !(1..=MAX_SPARKLINE_SYMBOLS).contains(&series.len()) {
            return Err("expected 1 to 500 sparkline series");
        }

        let mut symbols = HashSet::with_capacity(series.len());
        let interval_ms = timeframe.as_seconds() as u64 * 1_000;
        for row in &series {
            if !symbols.insert(&row.symbol) {
                return Err("duplicate sparkline market");
            }
            if row.status != MarketSparklineStatus::Ok {
                continue;
            }
            let Some(mut next) = row.from_ms else {
                return Err("missing sparkline start time");
            };
            if next < to_ms.saturating_sub(86_400_000) {
                return Err("sparkline starts before the 24h window");
            }
            for &(start, price) in &row.points {
                if start < next || start >= to_ms || start % interval_ms != 0 {
                    return Err("invalid sparkline bucket order, time or alignment");
                }
                if !price.is_finite() || price <= 0.0 {
                    return Err("invalid sparkline mark close");
                }
                next = start + 1;
            }
        }
        Ok(Self {
            window,
            timeframe,
            to_ms,
            series,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{MarketSparklineSeries, MarketSparklineStatus as Status, MarketSparklinesResponse};

    fn batch() -> Value {
        json!({
            "window": "24h", "timeframe": "30m", "toMs": 86_400_001,
            "series": [{
                "symbol": "SOL", "status": "ok", "fromMs": 1,
                "points": [[1_800_000, 10.0], [86_400_000, 11.5]]
            }]
        })
    }

    #[test]
    fn decodes_all_availability_states_and_isolates_future_statuses() {
        let mut value = batch();
        value["extra"] = json!(true);
        value["series"][0]["metadata"] = json!({"name": "Solana"});
        let rows = value["series"].as_array_mut().unwrap();
        for status in ["empty", "stale", "unavailable", "unknown_market"] {
            rows.push(json!({"symbol":status,"status":status,"fromMs":null,"points":[]}));
        }
        rows.insert(
            0,
            json!({"symbol":"NEW","status":"future","points":{"newShape":true}}),
        );
        let response: MarketSparklinesResponse = serde_json::from_value(value).unwrap();
        assert_eq!(
            response
                .series
                .iter()
                .map(|row| row.status)
                .collect::<Vec<_>>(),
            [
                Status::Unknown,
                Status::Ok,
                Status::Empty,
                Status::Stale,
                Status::Unavailable,
                Status::UnknownMarket
            ]
        );
        assert!(response.series[0].points.is_empty());
        assert_eq!(response.series[0].from_ms, None);
        assert_eq!(response.series[1].points[1], (86_400_000, 11.5));
    }

    #[test]
    fn rejects_invalid_known_series_and_points() {
        for row in [
            json!({"symbol":"SOL","status":"stale","points":[]}),
            json!({"symbol":"SOL","status":"empty","fromMs":null}),
            json!({"symbol":"SOL","status":"unavailable","fromMs":null,"points":[[0, 5]]}),
        ] {
            assert!(serde_json::from_value::<MarketSparklineSeries>(row).is_err());
        }
        for points in [
            json!([]),
            json!([[1_800_000]]),
            json!([[1_800_000, 5, false]]),
            json!([[1_800_000, 0]]),
            json!([[1_800_000, -1]]),
            json!([[1_800_000, "5"]]),
            json!([[0, 5]]),
            json!([[1_800_001, 5]]),
            json!([[88_200_000, 5]]),
            json!([[3_600_000, 1], [1_800_000, 2]]),
            json!([[1_800_000, 1], [1_800_000, 2]]),
        ] {
            let mut value = batch();
            value["series"][0]["points"] = points;
            assert!(
                serde_json::from_value::<MarketSparklinesResponse>(value.clone()).is_err(),
                "{value}"
            );
        }
        for (field, invalid) in [
            ("symbol", json!(" ")),
            ("symbol", json!("A,B")),
            ("status", json!("")),
            ("status", json!("stale")),
            ("fromMs", Value::Null),
            ("fromMs", json!(0)),
        ] {
            let mut value = batch();
            value["series"][0][field] = invalid;
            assert!(
                serde_json::from_value::<MarketSparklinesResponse>(value).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn enforces_the_fixed_window_and_unique_symbols() {
        for (field, invalid) in [
            ("window", json!("7d")),
            ("timeframe", json!("5m")),
            ("toMs", json!(86_400_000)),
            ("series", json!([])),
            (
                "series",
                json!([batch()["series"][0], batch()["series"][0]]),
            ),
        ] {
            let mut value = batch();
            value[field] = invalid;
            assert!(
                serde_json::from_value::<MarketSparklinesResponse>(value).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn accepts_the_full_batch_and_rejects_excess_series_or_points() {
        let points: Vec<_> = (1..=48).map(|i| (i * 1_800_000, 10.0)).collect();
        let mut value = batch();
        value["series"][0]["points"] = json!(points);
        let rows: Vec<_> = (0..500)
            .map(|i| {
                let mut row = value["series"][0].clone();
                row["symbol"] = json!(format!("M{i}"));
                row
            })
            .collect();
        value["series"] = Value::Array(rows);
        let response: MarketSparklinesResponse = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(response.series.len(), 500);
        assert_eq!(response.series[499].points.len(), 48);
        value["series"]
            .as_array_mut()
            .unwrap()
            .push(json!({"symbol":"ONE_MORE","status":"empty","fromMs":1,"points":[]}));
        assert!(serde_json::from_value::<MarketSparklinesResponse>(value).is_err());
        assert!(
            serde_json::from_value::<MarketSparklineSeries>(json!({
                "symbol":"SOL","status":"ok","fromMs":0,"points":vec![(0, 5.0); 49]
            }))
            .is_err()
        );
    }
}
