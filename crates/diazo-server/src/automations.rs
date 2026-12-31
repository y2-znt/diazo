//! Scheduled workflows, read by Rust (ADR 0017):
//! `GET /api/automations`, `GET /api/automations/<id>` and
//! `GET /api/automations/<id>/runs`. Writes, the scheduler and the runs stay on
//! Node until the next slices; same hand-back as `preferences.rs`.

use std::{error::Error, str::FromStr, sync::Arc};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Datelike, NaiveDate, Offset, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::Row;

use crate::{
    database::{Database, reasons},
    express_route,
    json::Json,
    preferences::fail,
    session::Sessions,
};

type Failure = Box<dyn Error + Send + Sync>;

const LIST: &str = include_str!("../queries/automations_list.sql");
const GET: &str = include_str!("../queries/automation_get.sql");
const OWNED: &str = include_str!("../queries/automation_owned.sql");
const RUNS: &str = include_str!("../queries/automation_runs_list.sql");
const RUNS_BEFORE: &str = include_str!("../queries/automation_runs_before.sql");

const DAY_MS: i64 = 86_400_000;
const DEFAULT_TZ: &str = "UTC";

pub struct Automations {
    database: Arc<Database>,
    sessions: Sessions,
}

#[derive(Debug, PartialEq)]
pub enum Asked {
    List,
    Get(String),
    Runs { id: String, before: Option<f64> },
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleKind {
    Daily,
    Weekdays,
    Weekly,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Schedule {
    pub kind: ScheduleKind,
    /// weekly only: 0 = Sunday … 6 = Saturday
    pub weekday: u8,
    /// wall-clock time in `tz`
    pub hour: u8,
    pub minute: u8,
    /// IANA zone the wall-clock time is read in, e.g. Europe/Berlin
    pub tz: String,
}

/// `shared/automations.ts` DEFAULT_SCHEDULE.
pub fn default_schedule() -> Schedule {
    Schedule {
        kind: ScheduleKind::Weekly,
        weekday: 1,
        hour: 9,
        minute: 0,
        tz: DEFAULT_TZ.to_owned(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WallClock {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    pub weekday: u8,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LastRun {
    id: String,
    started_at: i64,
    status: String,
    summary: Option<String>,
    failure: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Automation {
    id: String,
    name: String,
    enabled: bool,
    trigger: Value,
    schedule: Value,
    steps: Value,
    next_run_at: Option<i64>,
    last_run: Option<LastRun>,
    created_at: i64,
    updated_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    automation_id: String,
    started_at: i64,
    ended_at: Option<i64>,
    status: String,
    summary: Option<String>,
    error: Option<String>,
    canvas_id: Option<String>,
    failure: Option<String>,
}

impl Automations {
    pub fn new(database: Arc<Database>, sessions: Sessions) -> Self {
        Self { database, sessions }
    }

    /// The user of a request this server may answer, or `None` when the
    /// request goes back to Node.
    pub async fn writer(&self, headers: &HeaderMap) -> Option<String> {
        self.sessions.writer(headers).await
    }

    /// Answers a request this server owns. It never writes.
    pub async fn answer(
        &self,
        asked: Asked,
        user: &str,
        headers: &HeaderMap,
        _body: &[u8],
    ) -> Response {
        match asked {
            Asked::List => self.list(user, headers).await,
            Asked::Get(id) => match self.get(user, &id).await {
                Ok(Some(automation)) => match Json::of(&automation).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
            Asked::Runs { id, before } => match self.runs(user, &id, before).await {
                Ok(Some(runs)) => match Json::of(&runs).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Ok(None) => not_found(headers).await,
                Err(error) => unavailable(headers, &*error).await,
            },
        }
    }

    async fn list(&self, user: &str, headers: &HeaderMap) -> Response {
        match self.database.owned_rows(LIST, &[user]).await {
            Ok(rows) => match rows_of(&rows) {
                Ok(items) => match Json::of(&items).await {
                    Ok(json) => json.answer(headers).await,
                    Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                },
                Err(error) => unavailable(headers, &*error).await,
            },
            Err(error) => unavailable(headers, &*error).await,
        }
    }

    async fn get(&self, user: &str, id: &str) -> Result<Option<Automation>, Failure> {
        let rows = self.database.owned_rows(GET, &[id, user]).await?;
        rows.first().map(automation_of).transpose()
    }

    async fn runs(
        &self,
        user: &str,
        id: &str,
        before: Option<f64>,
    ) -> Result<Option<Vec<Run>>, Failure> {
        if self
            .database
            .owned_rows(OWNED, &[id, user])
            .await?
            .is_empty()
        {
            return Ok(None);
        }
        let rows = match before {
            Some(before) => {
                let text = js_number_text(before);
                self.database.owned_rows(RUNS_BEFORE, &[id, &text]).await?
            }
            None => self.database.owned_rows(RUNS, &[id]).await?,
        };
        let runs = rows.iter().map(run_of).collect::<Result<Vec<_>, _>>()?;
        Ok(Some(runs))
    }
}

async fn not_found(headers: &HeaderMap) -> Response {
    fail(headers, StatusCode::NOT_FOUND, "not found").await
}

async fn unavailable(headers: &HeaderMap, error: &(dyn Error + Send + Sync + 'static)) -> Response {
    eprintln!("automations not read: {}", reasons(error));
    fail(
        headers,
        StatusCode::INTERNAL_SERVER_ERROR,
        "automations unavailable",
    )
    .await
}

fn value_of(text: Option<String>) -> Result<Option<Value>, Failure> {
    text.map(|text| serde_json::from_str(&text).map_err(Into::into))
        .transpose()
}

fn rows_of(rows: &[Row]) -> Result<Vec<Automation>, Failure> {
    rows.iter().map(automation_of).collect()
}

fn automation_of(row: &Row) -> Result<Automation, Failure> {
    let last_id: Option<String> = row.try_get("last_id")?;
    let last_run = match last_id {
        None => None,
        Some(id) => Some(LastRun {
            id,
            started_at: row.try_get("last_started_at")?,
            status: row.try_get("last_status")?,
            summary: row.try_get("last_summary")?,
            failure: reconnect(row.try_get("last_failure")?),
        }),
    };
    Ok(Automation {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        enabled: row.try_get("enabled")?,
        trigger: value_of(row.try_get("trigger")?)?.unwrap_or(Value::Null),
        schedule: value_of(row.try_get("schedule")?)?.unwrap_or(Value::Null),
        steps: value_of(row.try_get("steps")?)?.unwrap_or(Value::Null),
        next_run_at: row.try_get("next_run_at")?,
        last_run,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn run_of(row: &Row) -> Result<Run, Failure> {
    Ok(Run {
        id: row.try_get("id")?,
        automation_id: row.try_get("automation_id")?,
        started_at: row.try_get("started_at")?,
        ended_at: row.try_get("ended_at")?,
        status: row.try_get("status")?,
        summary: row.try_get("summary")?,
        error: row.try_get("error")?,
        canvas_id: row.try_get("canvas_id")?,
        failure: reconnect(row.try_get("failure")?),
    })
}

fn reconnect(value: Option<String>) -> Option<String> {
    value.filter(|failure| failure == "reconnect")
}

/// What is asked for, when it is written as the app writes it.
pub fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    if *method != Method::GET {
        return None;
    }
    let parts = express_route::segments(uri)?;
    let [api, base, rest @ ..] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") || !express_route::literal(base, "automations") {
        return None;
    }
    match rest {
        [] => Some(Asked::List),
        [id] => Some(Asked::Get(express_route::param(id)?)),
        [id, runs] if express_route::literal(runs, "runs") => Some(Asked::Runs {
            id: express_route::param(id)?,
            before: before_of(uri.query())?,
        }),
        _ => None,
    }
}

/// `Number(req.query.before) || undefined`, or `None` to leave the request to
/// Node when the query is not a plain single value.
fn before_of(query: Option<&str>) -> Option<Option<f64>> {
    let Some(query) = query else {
        return Some(None);
    };
    let mut seen = false;
    let mut raw = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = decode_query(key)?;
        if key == "before" {
            if seen {
                return None;
            }
            seen = true;
            raw = Some(decode_query(value)?);
        } else if key.starts_with("before[") {
            return None;
        }
    }
    let Some(raw) = raw else {
        return Some(None);
    };
    let number = js_number(&raw)?;
    match number {
        None => Some(None),
        Some(0.0) => Some(None),
        Some(number) => Some(Some(number)),
    }
}

fn decode_query(raw: &str) -> Option<String> {
    let spaced = raw.replace('+', " ");
    percent_encoding::percent_decode_str(&spaced)
        .decode_utf8()
        .ok()
        .map(|text| text.into_owned())
}

/// `Number(text)` where `None` is NaN. `Err` is data Node refuses to bind.
fn js_number(text: &str) -> Option<Option<f64>> {
    let text = text.trim();
    if text.is_empty() {
        return Some(Some(0.0));
    }
    if text == "Infinity" || text == "+Infinity" {
        return None;
    }
    if text == "-Infinity" {
        return None;
    }
    if let Some(hex) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return Some(u64::from_str_radix(hex, 16).ok().map(|value| value as f64));
    }
    if let Some(bin) = text.strip_prefix("0b").or_else(|| text.strip_prefix("0B")) {
        return Some(u64::from_str_radix(bin, 2).ok().map(|value| value as f64));
    }
    if let Some(oct) = text.strip_prefix("0o").or_else(|| text.strip_prefix("0O")) {
        return Some(u64::from_str_radix(oct, 8).ok().map(|value| value as f64));
    }
    if text == "NaN" || text == "+NaN" || text == "-NaN" {
        return Some(None);
    }
    // Rust reads `inf`, JavaScript does not.
    if text.eq_ignore_ascii_case("inf")
        || text.eq_ignore_ascii_case("+inf")
        || text.eq_ignore_ascii_case("-inf")
        || text.eq_ignore_ascii_case("infinity")
        || text.eq_ignore_ascii_case("+infinity")
        || text.eq_ignore_ascii_case("-infinity")
    {
        return Some(None);
    }
    Some(text.parse::<f64>().ok())
}

/// The number as Postgres reads it from a JavaScript number.
fn js_number_text(number: f64) -> String {
    let text = format!("{number}");
    if text == "-0" { "0".to_owned() } else { text }
}

/// An IANA zone as `Intl.DateTimeFormat` reads it: names are not case-sensitive.
fn tz_of(tz: &str) -> Option<Tz> {
    Tz::from_str(tz).ok().or_else(|| {
        chrono_tz::TZ_VARIANTS
            .iter()
            .copied()
            .find(|known| known.name().eq_ignore_ascii_case(tz))
    })
}

/// `isValidTimeZone` of `shared/automations.ts`.
pub fn is_valid_time_zone(tz: &str) -> bool {
    tz_of(tz).is_some()
}

fn zone(tz: &str) -> Tz {
    tz_of(tz).unwrap_or(chrono_tz::UTC)
}

fn offset_at(at: i64, tz: Tz) -> Option<i64> {
    let seconds = at.div_euclid(1000) * 1000;
    let utc = DateTime::<Utc>::from_timestamp_millis(seconds)?;
    let offset = tz
        .offset_from_utc_datetime(&utc.naive_utc())
        .fix()
        .local_minus_utc();
    Some(i64::from(offset) * 1000)
}

/// The wall clock in `tz` at the instant `at`.
pub fn wall_clock(at: i64, tz: &str) -> Option<WallClock> {
    let tz = zone(tz);
    let seconds = at.div_euclid(1000) * 1000;
    let local = DateTime::<Utc>::from_timestamp_millis(seconds + offset_at(seconds, tz)?)?;
    Some(WallClock {
        year: local.year(),
        month: local.month(),
        day: local.day(),
        hour: local.hour(),
        minute: local.minute(),
        second: local.second(),
        weekday: local.weekday().num_days_from_sunday() as u8,
    })
}

/// The instant a wall-clock time in `tz` happens, with the same resolution as
/// Node around a DST jump: a nonexistent time goes to the instant an hour
/// later, an ambiguous one to its first occurrence.
pub fn zoned_time(
    tz: &str,
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
) -> Option<i64> {
    let tz = zone(tz);
    let naive = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, 0)?;
    let guess = Utc.from_utc_datetime(&naive).timestamp_millis();
    let offset = offset_at(guess, tz)?;
    let result = guess - offset;
    let settled = offset_at(result, tz)?;
    Some(if settled == offset {
        result
    } else {
        guess - settled
    })
}

/// The next instant strictly after `after` that the schedule fires.
pub fn next_run_at(schedule: &Schedule, after: i64) -> Option<i64> {
    let tz_name = if is_valid_time_zone(&schedule.tz) {
        schedule.tz.as_str()
    } else {
        DEFAULT_TZ
    };
    let now = wall_clock(after, tz_name)?;
    let today = NaiveDate::from_ymd_opt(now.year, now.month, now.day)?;
    for ahead in 0..=8 {
        let date = today.checked_add_signed(chrono::Duration::days(ahead))?;
        let candidate = zoned_time(
            tz_name,
            date.year(),
            date.month(),
            date.day(),
            u32::from(schedule.hour),
            u32::from(schedule.minute),
        )?;
        if candidate <= after {
            continue;
        }
        let weekday = wall_clock(candidate, tz_name)?.weekday;
        if schedule.kind == ScheduleKind::Weekly && weekday != schedule.weekday {
            continue;
        }
        if schedule.kind == ScheduleKind::Weekdays && (weekday == 0 || weekday == 6) {
            continue;
        }
        return Some(candidate);
    }
    Some(after + 7 * DAY_MS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_plain_address_is_ours() {
        let asked =
            |method: Method, uri: &'static str| super::asked(&method, &Uri::from_static(uri));
        assert_eq!(asked(Method::GET, "/api/automations"), Some(Asked::List));
        assert_eq!(asked(Method::GET, "/api/automations/"), Some(Asked::List));
        assert_eq!(
            asked(Method::GET, "/API/Automations?x=1"),
            Some(Asked::List)
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1"),
            Some(Asked::Get("a1".to_owned()))
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: None
            })
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs?before=1234"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: Some(1234.0)
            })
        );
        assert_eq!(
            asked(Method::GET, "/api/automations/a1/runs?before=abc"),
            Some(Asked::Runs {
                id: "a1".to_owned(),
                before: None
            })
        );
        for (method, uri) in [
            (Method::POST, "/api/automations"),
            (Method::PATCH, "/api/automations/a1"),
            (Method::DELETE, "/api/automations/a1"),
            (Method::POST, "/api/automations/a1/run"),
            (Method::GET, "/api/automations/a1/unknown"),
            (Method::GET, "/api/automations/a1/runs/more"),
            (Method::GET, "/api/automation"),
            (Method::GET, "/api/%61utomations"),
        ] {
            assert_eq!(
                super::asked(&method, &Uri::from_static(uri)),
                None,
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn before_is_read_like_number_of_a_query_value() {
        assert_eq!(before_of(Some("before=")), Some(None));
        assert_eq!(before_of(Some("before=0")), Some(None));
        assert_eq!(before_of(Some("before=abc")), Some(None));
        assert_eq!(before_of(Some("before=-5")), Some(Some(-5.0)));
        assert_eq!(before_of(Some("before=1.5")), Some(Some(1.5)));
        assert_eq!(before_of(Some("before=0x10")), Some(Some(16.0)));
        assert_eq!(before_of(Some("before=1&before=2")), None);
        assert_eq!(before_of(Some("before[]=1")), None);
        assert_eq!(before_of(Some("before=Infinity")), None);
        assert_eq!(before_of(Some("other=1")), Some(None));
        assert_eq!(before_of(Some("before=%31%32")), Some(Some(12.0)));
    }

    #[test]
    fn values_are_checked() {
        let schedule: Schedule = serde_json::from_value(json!({
            "kind": "daily", "weekday": 0, "hour": 9, "minute": 0, "tz": "UTC"
        }))
        .expect("schedule");
        assert_eq!(schedule.kind, ScheduleKind::Daily);
        assert!(reconnect(Some("reconnect".to_owned())).is_some());
        assert!(reconnect(Some("other".to_owned())).is_none());
        assert!(reconnect(None).is_none());
    }

    /* Same vectors as tests/automations.test.ts; 2026-09-09 is a Wednesday. */
    #[test]
    fn fires_next_monday_0900_in_the_zone_not_utc() {
        let wed = 1_788_955_200_000; // 2026-09-09T12:00:00Z
        let at = next_run_at(
            &Schedule {
                kind: ScheduleKind::Weekly,
                weekday: 1,
                hour: 9,
                minute: 0,
                tz: "Europe/Berlin".to_owned(),
            },
            wed,
        )
        .expect("next run");
        assert_eq!(at, 1_789_369_200_000); // 2026-09-14T07:00:00Z
        let wall = wall_clock(at, "Europe/Berlin").expect("wall");
        assert_eq!((wall.weekday, wall.hour, wall.minute), (1, 9, 0));
    }

    #[test]
    fn same_day_when_the_time_is_still_ahead() {
        let wed = 1_788_955_200_000;
        let daily = |hour, minute| Schedule {
            kind: ScheduleKind::Daily,
            weekday: 0,
            hour,
            minute,
            tz: "UTC".to_owned(),
        };
        assert_eq!(
            next_run_at(&daily(15, 30), wed).expect("next"),
            1_788_967_800_000
        );
        assert_eq!(
            next_run_at(&daily(15, 30), 1_788_967_800_000).expect("next"),
            1_789_054_200_000
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        let fri = 1_789_156_800_000; // 2026-09-11T20:00:00Z
        let at = next_run_at(
            &Schedule {
                kind: ScheduleKind::Weekdays,
                weekday: 0,
                hour: 9,
                minute: 0,
                tz: "UTC".to_owned(),
            },
            fri,
        )
        .expect("next");
        assert_eq!(at, 1_789_376_400_000); // 2026-09-14T09:00:00Z
    }

    #[test]
    fn survives_a_dst_change_between_now_and_the_run() {
        let before = 1_792_756_800_000; // 2026-10-23T12:00:00Z
        let at = next_run_at(
            &Schedule {
                kind: ScheduleKind::Weekly,
                weekday: 1,
                hour: 9,
                minute: 0,
                tz: "Europe/Berlin".to_owned(),
            },
            before,
        )
        .expect("next");
        assert_eq!(at, 1_793_001_600_000); // 2026-10-26T08:00:00Z
    }

    #[test]
    fn a_zone_name_ignores_case_like_intl() {
        assert!(is_valid_time_zone("Europe/Berlin"));
        assert!(is_valid_time_zone("europe/berlin"));
        assert!(is_valid_time_zone("utc"));
        assert!(!is_valid_time_zone("Mars/Olympus"));
        assert!(!is_valid_time_zone(""));
        assert_eq!(
            next_run_at(
                &Schedule {
                    kind: ScheduleKind::Daily,
                    weekday: 0,
                    hour: 9,
                    minute: 0,
                    tz: "europe/berlin".to_owned(),
                },
                1_788_955_200_000,
            ),
            next_run_at(
                &Schedule {
                    kind: ScheduleKind::Daily,
                    weekday: 0,
                    hour: 9,
                    minute: 0,
                    tz: "Europe/Berlin".to_owned(),
                },
                1_788_955_200_000,
            )
        );
    }

    #[test]
    fn an_unknown_zone_falls_back_to_utc() {
        let wed = 1_788_955_200_000;
        assert_eq!(
            next_run_at(
                &Schedule {
                    kind: ScheduleKind::Daily,
                    weekday: 0,
                    hour: 9,
                    minute: 0,
                    tz: "Mars/Olympus".to_owned(),
                },
                wed,
            )
            .expect("next"),
            1_789_030_800_000
        );
    }

    #[test]
    fn nonexistent_and_ambiguous_local_times_follow_node() {
        // Berlin springs forward on 2026-03-29 at 02:00 local: 02:30 does
        // not exist and resolves to 03:30 CEST (01:30Z).
        assert_eq!(
            zoned_time("Europe/Berlin", 2026, 3, 29, 2, 30),
            Some(1_774_747_800_000)
        );
        // Berlin falls back on 2026-10-25 at 03:00 local: 02:30 happens
        // twice. Node's offset correction lands on the second, CET (01:30Z).
        assert_eq!(
            zoned_time("Europe/Berlin", 2026, 10, 25, 2, 30),
            Some(1_792_891_800_000)
        );
    }
}
