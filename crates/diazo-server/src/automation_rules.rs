//! The rules of `shared/automations.ts`, in Rust: schedule math, input
//! normalization and what makes a workflow incomplete.

use std::{collections::HashMap, sync::OnceLock};

use jiff::{
    Timestamp, civil,
    tz::{self, TimeZone},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::{
    canvas_edits::{js_string, js_truthy},
    canvas_state::js_trim,
};

pub const MAX_STEPS: usize = 6;
pub const MAX_NAME: usize = 80;
pub const MAX_PROMPT: usize = 4_000;
pub const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
pub const DEFAULT_TZ: &str = "UTC";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ScheduleKind {
    Daily,
    Weekdays,
    Weekly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

impl Default for Schedule {
    fn default() -> Self {
        Self {
            kind: ScheduleKind::Weekly,
            weekday: 1,
            hour: 9,
            minute: 0,
            tz: DEFAULT_TZ.to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trigger {
    Schedule,
    Approval { canvas_id: String },
}

impl Trigger {
    pub fn to_value(&self) -> Value {
        match self {
            Self::Schedule => json!({ "type": "schedule" }),
            Self::Approval { canvas_id } => json!({ "type": "approval", "canvasId": canvas_id }),
        }
    }

    pub fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        match object.get("type")?.as_str()? {
            "schedule" => Some(Self::Schedule),
            "approval" => Some(Self::Approval {
                canvas_id: object.get("canvasId")?.as_str()?.to_owned(),
            }),
            _ => None,
        }
    }

    pub fn is_approval(&self) -> bool {
        matches!(self, Self::Approval { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Pull {
        id: String,
        account_id: String,
        filter: String,
        canvas_id: String,
    },
    Agent {
        id: String,
        title: String,
        prompt: String,
        roles: Vec<String>,
        canvas_id: String,
    },
    Slack {
        id: String,
        canvas_id: String,
        channel_id: String,
        message: String,
    },
    Linear {
        id: String,
        canvas_id: String,
        team_id: String,
        title: String,
        description: String,
    },
}

impl Step {
    pub fn id(&self) -> &str {
        match self {
            Self::Pull { id, .. }
            | Self::Agent { id, .. }
            | Self::Slack { id, .. }
            | Self::Linear { id, .. } => id,
        }
    }

    pub fn canvas_id(&self) -> &str {
        match self {
            Self::Pull { canvas_id, .. }
            | Self::Agent { canvas_id, .. }
            | Self::Slack { canvas_id, .. }
            | Self::Linear { canvas_id, .. } => canvas_id,
        }
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::Pull {
                id,
                account_id,
                filter,
                canvas_id,
            } => json!({
                "id": id,
                "type": "pull",
                "provider": "meta",
                "accountId": account_id,
                "filter": filter,
                "canvasId": canvas_id,
            }),
            Self::Agent {
                id,
                title,
                prompt,
                roles,
                canvas_id,
            } => json!({
                "id": id,
                "type": "agent",
                "title": title,
                "prompt": prompt,
                "roles": roles,
                "canvasId": canvas_id,
            }),
            Self::Slack {
                id,
                canvas_id,
                channel_id,
                message,
            } => json!({
                "id": id,
                "type": "slack",
                "canvasId": canvas_id,
                "channelId": channel_id,
                "message": message,
            }),
            Self::Linear {
                id,
                canvas_id,
                team_id,
                title,
                description,
            } => json!({
                "id": id,
                "type": "linear",
                "canvasId": canvas_id,
                "teamId": team_id,
                "title": title,
                "description": description,
            }),
        }
    }

    pub(crate) fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let text = |key: &str| -> String {
            object
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let id = text("id");
        match object.get("type")?.as_str()? {
            "pull" => Some(Self::Pull {
                id,
                account_id: text("accountId"),
                filter: match object.get("filter").and_then(Value::as_str) {
                    Some("all") => "all".to_owned(),
                    _ => "active".to_owned(),
                },
                canvas_id: text("canvasId"),
            }),
            "agent" => Some(Self::Agent {
                id,
                title: text("title"),
                prompt: text("prompt"),
                roles: match object.get("roles") {
                    Some(Value::Array(items)) => items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                    _ => vec!["doop".to_owned()],
                },
                canvas_id: text("canvasId"),
            }),
            "slack" => Some(Self::Slack {
                id,
                canvas_id: text("canvasId"),
                channel_id: text("channelId"),
                message: text("message"),
            }),
            "linear" => Some(Self::Linear {
                id,
                canvas_id: text("canvasId"),
                team_id: text("teamId"),
                title: text("title"),
                description: text("description"),
            }),
            _ => None,
        }
    }
}

impl Serialize for Step {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.to_value().serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Step {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        Self::from_value(&value).ok_or_else(|| serde::de::Error::custom("unknown step"))
    }
}

/// `roleName` of `shared/agents.ts`: the first role's display name.
pub fn role_name(id: Option<&str>) -> &'static str {
    match id.unwrap_or("doop") {
        "ux" => "UX Lead",
        "copy" => "Copywriter",
        "brand" => "Brand Compliance",
        "a11y" => "Accessibility",
        "polish" => "Visual Polish",
        _ => "Diazo",
    }
}

pub fn steps_values(steps: &[Step]) -> Value {
    Value::Array(steps.iter().map(Step::to_value).collect())
}

pub fn steps_from_value(value: &Value) -> Vec<Step> {
    match value {
        Value::Array(items) => items.iter().filter_map(Step::from_value).collect(),
        _ => Vec::new(),
    }
}

/// The fields a create or update request carries, after normalization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedInput {
    pub name: String,
    pub enabled: bool,
    pub trigger: Trigger,
    pub schedule: Schedule,
    pub steps: Vec<Step>,
}

#[derive(Debug, Clone)]
pub struct CurrentInput {
    pub name: String,
    pub enabled: bool,
    pub trigger: Trigger,
    pub schedule: Schedule,
    pub steps: Vec<Step>,
}

/// The name, switch and trigger of a create or update request; the trigger's
/// watched canvas is checked before the steps are read, as Node does.
pub fn parse_head(
    body: &Value,
    current: Option<&CurrentInput>,
) -> Result<(String, bool, Trigger), String> {
    let object = body.as_object();
    let field = |key: &str| object.and_then(|object| object.get(key));
    let name = match field("name") {
        None => current
            .map(|current| current.name.clone())
            .unwrap_or_else(|| "Untitled automation".to_owned()),
        Some(value) => slice_js(js_trim(&js_string(value)), MAX_NAME).to_owned(),
    };
    if name.is_empty() {
        return Err("name is required".to_owned());
    }
    let enabled = match field("enabled") {
        None => current.is_none_or(|current| current.enabled),
        Some(value) => js_truthy(value),
    };
    let trigger = match field("trigger") {
        None => current.map_or(Trigger::Schedule, |current| current.trigger.clone()),
        Some(value) => normalize_trigger(value)?,
    };
    Ok((name, enabled, trigger))
}

/// The schedule and steps of a create or update request.
pub fn parse_tail(
    body: &Value,
    current: Option<&CurrentInput>,
) -> Result<(Schedule, Vec<Step>), String> {
    let object = body.as_object();
    let field = |key: &str| object.and_then(|object| object.get(key));
    let schedule = match field("schedule") {
        None => current.map_or_else(Schedule::default, |current| current.schedule.clone()),
        Some(value) => normalize_schedule(value),
    };
    let steps = match field("steps") {
        None => current.map_or_else(Vec::new, |current| current.steps.clone()),
        Some(value) => normalize_steps(value)?,
    };
    Ok((schedule, steps))
}

/// `parseInput` of `server/automations.ts`, before the canvas access checks.
pub fn parse_input(body: &Value) -> Result<ParsedInput, String> {
    let (name, enabled, trigger) = parse_head(body, None)?;
    let (schedule, steps) = parse_tail(body, None)?;
    Ok(ParsedInput {
        name,
        enabled,
        trigger,
        schedule,
        steps,
    })
}

/// `parseInput` when a saved row exists: carried fields replace, absent ones
/// stay.
pub fn parse_update(body: &Value, current: &CurrentInput) -> Result<ParsedInput, String> {
    let (name, enabled, trigger) = parse_head(body, Some(current))?;
    let (schedule, steps) = parse_tail(body, Some(current))?;
    Ok(ParsedInput {
        name,
        enabled,
        trigger,
        schedule,
        steps,
    })
}

/// The checks `parseInput` makes once it knows the steps and trigger.
pub fn check_trigger_steps(parsed: &ParsedInput) -> Result<(), String> {
    if let Trigger::Approval { canvas_id } = &parsed.trigger
        && parsed
            .steps
            .iter()
            .any(|step| !step.canvas_id().is_empty() && step.canvas_id() != canvas_id)
    {
        return Err("Approval workflow steps must use the watched canvas".to_owned());
    }
    Ok(())
}

/// `normalizeTrigger`.
pub fn normalize_trigger(raw: &Value) -> Result<Trigger, String> {
    let Some(object) = raw.as_object() else {
        return Err("Choose a schedule or approval trigger".to_owned());
    };
    match object.get("type").and_then(Value::as_str) {
        Some("schedule") => Ok(Trigger::Schedule),
        Some("approval") => match object.get("canvasId").and_then(Value::as_str) {
            Some(canvas_id) => Ok(Trigger::Approval {
                canvas_id: js_trim(canvas_id).to_owned(),
            }),
            None => Err("Choose a schedule or approval trigger".to_owned()),
        },
        _ => Err("Choose a schedule or approval trigger".to_owned()),
    }
}

/// `normalizeSchedule`.
pub fn normalize_schedule(raw: &Value) -> Schedule {
    let empty = Map::new();
    let object = raw.as_object().unwrap_or(&empty);
    let kind = match object.get("kind").and_then(Value::as_str) {
        Some("daily") => ScheduleKind::Daily,
        Some("weekdays") => ScheduleKind::Weekdays,
        _ => ScheduleKind::Weekly,
    };
    let tz = match object.get("tz").and_then(Value::as_str) {
        Some(tz) if is_valid_time_zone(tz) => tz.to_owned(),
        _ => DEFAULT_TZ.to_owned(),
    };
    let defaults = Schedule::default();
    Schedule {
        kind,
        weekday: as_int(object.get("weekday"), 0, 6, u32::from(defaults.weekday)) as u8,
        hour: as_int(object.get("hour"), 0, 23, u32::from(defaults.hour)) as u8,
        minute: as_int(object.get("minute"), 0, 59, u32::from(defaults.minute)) as u8,
        tz,
    }
}

fn as_int(value: Option<&Value>, min: u32, max: u32, fallback: u32) -> u32 {
    let number = match value {
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => parse_js_number(text),
        _ => f64::NAN,
    };
    if !number.is_finite()
        || number.fract() != 0.0
        || number < f64::from(min)
        || number > f64::from(max)
    {
        return fallback;
    }
    number as u32
}

fn parse_js_number(raw: &str) -> f64 {
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if !rest.is_empty() && rest.bytes().all(|byte| (byte as char).is_digit(radix)) {
                return f64::from(u32::from_str_radix(rest, radix).unwrap_or(0));
            }
            return f64::NAN;
        }
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

/// `normalizeSteps`.
pub fn normalize_steps(raw: &Value) -> Result<Vec<Step>, String> {
    let Value::Array(items) = raw else {
        return Err("steps must be a list".to_owned());
    };
    if items.len() > MAX_STEPS {
        return Err(format!("at most {MAX_STEPS} steps"));
    }
    let mut out = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let object = item.as_object();
        let field = |key: &str| object.and_then(|object| object.get(key));
        let canvas_id = match field("canvasId").and_then(Value::as_str) {
            Some(value) => js_trim(value).to_owned(),
            None => String::new(),
        };
        let text = |key: &str, max: usize| match field(key).and_then(Value::as_str) {
            Some(value) => slice_js(js_trim(value), max).to_owned(),
            None => String::new(),
        };
        let step = match field("type").and_then(Value::as_str) {
            Some("slack") => Some(Step::Slack {
                id: step_id(field("id"), index),
                canvas_id,
                channel_id: text("channelId", 100),
                message: text("message", MAX_PROMPT),
            }),
            Some("linear") => Some(Step::Linear {
                id: step_id(field("id"), index),
                canvas_id,
                team_id: text("teamId", 100),
                title: text("title", 200),
                description: text("description", MAX_PROMPT),
            }),
            Some("pull") => Some(Step::Pull {
                id: step_id(field("id"), index),
                account_id: match field("accountId").and_then(Value::as_str) {
                    Some(value) => slice_js(js_trim(value), 40).to_owned(),
                    None => String::new(),
                },
                filter: match field("filter").and_then(Value::as_str) {
                    Some("all") => "all".to_owned(),
                    _ => "active".to_owned(),
                },
                canvas_id,
            }),
            Some("agent") => Some(Step::Agent {
                id: step_id(field("id"), index),
                title: text("title", MAX_NAME),
                prompt: text("prompt", MAX_PROMPT),
                roles: normalize_pipeline(field("roles"))
                    .into_iter()
                    .take(1)
                    .collect(),
                canvas_id,
            }),
            _ => None,
        };
        if let Some(step) = step {
            out.push(step);
        }
    }
    if out.len() != items.len() {
        return Err(
            "each step must be a pull, agent task, Slack message or Linear ticket".to_owned(),
        );
    }
    let mut seen = std::collections::HashSet::new();
    if !out.iter().all(|step| seen.insert(step.id().to_owned())) {
        return Err("step ids must be unique".to_owned());
    }
    Ok(out)
}

fn step_id(raw: Option<&Value>, index: usize) -> String {
    if let Some(Value::String(text)) = raw
        && !text.is_empty()
        && text.len() <= 24
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return text.clone();
    }
    format!("s{}", index + 1)
}

/// `normalizePipeline` from `shared/agents.ts`: known role ids only, in order,
/// and `doop` when none is known.
fn normalize_pipeline(raw: Option<&Value>) -> Vec<String> {
    const ROLES: [&str; 6] = ["doop", "ux", "copy", "brand", "a11y", "polish"];
    let mut out = Vec::new();
    if let Some(Value::Array(items)) = raw {
        for item in items {
            let id = js_string(item);
            if ROLES.contains(&id.as_str()) && !out.contains(&id) {
                out.push(id);
            }
        }
    }
    if out.is_empty() {
        out.push("doop".to_owned());
    }
    out
}

/// `incompleteReason`: what a saved workflow still lacks before it can run.
pub fn incomplete_reason(steps: &[Step], trigger: Option<&Trigger>) -> Option<String> {
    if let Some(Trigger::Approval { canvas_id }) = trigger
        && canvas_id.is_empty()
    {
        return Some("Pick a canvas to watch for approvals".to_owned());
    }
    if steps.is_empty() {
        return Some("Add a step".to_owned());
    }
    for step in steps {
        if step.canvas_id().is_empty() {
            return Some("Pick a canvas for every step".to_owned());
        }
        match step {
            Step::Pull { account_id, .. } if account_id.is_empty() => {
                return Some("Pick a Meta ad account".to_owned());
            }
            Step::Agent { prompt, .. } if prompt.is_empty() => {
                return Some("Write what the agent should do".to_owned());
            }
            Step::Slack {
                channel_id,
                message,
                ..
            } => {
                if !valid_slack_channel(channel_id) {
                    return Some("Enter a Slack channel ID".to_owned());
                }
                if message.is_empty() {
                    return Some("Write a Slack message".to_owned());
                }
            }
            Step::Linear { team_id, title, .. } => {
                if team_id.is_empty() {
                    return Some("Choose a Linear team".to_owned());
                }
                if title.is_empty() {
                    return Some("Write a Linear ticket title".to_owned());
                }
            }
            _ => {}
        }
    }
    None
}

fn valid_slack_channel(channel_id: &str) -> bool {
    let mut bytes = channel_id.bytes();
    let first = bytes.next();
    let rest: Vec<u8> = bytes.collect();
    matches!(first, Some(b'C' | b'G'))
        && !rest.is_empty()
        && rest
            .iter()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

/// When the scheduler should fire this row next — `None` while it cannot run.
pub fn schedule_next(
    enabled: bool,
    trigger: &Trigger,
    schedule: &Schedule,
    steps: &[Step],
    after: i64,
) -> Option<i64> {
    if !enabled || trigger.is_approval() || incomplete_reason(steps, Some(trigger)).is_some() {
        return None;
    }
    next_run_at(schedule, after)
}

pub fn slice_js(text: &str, max_units: usize) -> &str {
    let mut units = 0;
    let mut end = 0;
    for (index, letter) in text.char_indices() {
        let width = letter.len_utf16();
        if units + width > max_units {
            break;
        }
        units += width;
        end = index + letter.len_utf8();
    }
    &text[..end]
}

/* ------------------------------------------------------------------ */
/* Time zones and schedule math                                        */

/// Node's ICU short zone names and the tzdb zone that carries the same rules.
const SHORT_ZONES: [(&str, &str); 28] = [
    ("ACT", "Australia/Darwin"),
    ("AET", "Australia/Sydney"),
    ("AGT", "America/Argentina/Buenos_Aires"),
    ("ART", "Africa/Cairo"),
    ("AST", "America/Anchorage"),
    ("BET", "America/Sao_Paulo"),
    ("BST", "Asia/Dhaka"),
    ("CAT", "Africa/Harare"),
    ("CNT", "America/St_Johns"),
    ("CST", "America/Chicago"),
    ("CTT", "Asia/Shanghai"),
    ("EAT", "Africa/Addis_Ababa"),
    ("ECT", "Europe/Paris"),
    ("IET", "America/Indiana/Indianapolis"),
    ("IST", "Asia/Kolkata"),
    ("JST", "Asia/Tokyo"),
    ("MIT", "Pacific/Apia"),
    ("NET", "Asia/Yerevan"),
    ("NST", "Pacific/Auckland"),
    ("PLT", "Asia/Karachi"),
    ("PNT", "America/Phoenix"),
    ("PRC", "Asia/Shanghai"),
    ("PRT", "America/Puerto_Rico"),
    ("PST", "America/Los_Angeles"),
    ("ROC", "Asia/Taipei"),
    ("ROK", "Asia/Seoul"),
    ("SST", "Pacific/Guadalcanal"),
    ("VST", "Asia/Ho_Chi_Minh"),
];

fn zones_by_lower() -> &'static HashMap<String, TimeZone> {
    static ZONES: OnceLock<HashMap<String, TimeZone>> = OnceLock::new();
    ZONES.get_or_init(|| {
        let mut zones = HashMap::new();
        for name in tz::db().available() {
            let name = name.to_string();
            if let Ok(zone) = TimeZone::get(&name) {
                zones.entry(name.to_ascii_lowercase()).or_insert(zone);
            }
        }
        zones
    })
}

fn short_zone(name: &str) -> Option<&'static str> {
    if let Some((_, zone)) = SHORT_ZONES
        .iter()
        .find(|(short, _)| short.eq_ignore_ascii_case(name))
    {
        return Some(zone);
    }
    const TZDB_SHORT: [&str; 10] = [
        "CET", "EET", "EST", "GMT", "HST", "MET", "MST", "UCT", "UTC", "WET",
    ];
    TZDB_SHORT
        .iter()
        .find(|short| short.eq_ignore_ascii_case(name))
        .copied()
}

/// A numeric offset as ECMA-402 reads it: `+02`, `+02:00`, `+0200` (hours up
/// to 23, minutes up to 59).
fn offset_zone(name: &str) -> Option<TimeZone> {
    let bytes = name.as_bytes();
    let sign = match bytes.first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    if !name.is_ascii() {
        return None;
    }
    let rest = &name[1..];
    let (hours, minutes) = match rest.len() {
        2 => (&rest[..2], "0"),
        4 => (&rest[..2], &rest[2..]),
        5 if rest.as_bytes()[2] == b':' => (&rest[..2], &rest[3..]),
        _ => return None,
    };
    if !hours.bytes().all(|byte| byte.is_ascii_digit())
        || !minutes.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let hours: i32 = hours.parse().ok()?;
    let minutes: i32 = minutes.parse().ok()?;
    if hours > 23 || minutes > 59 {
        return None;
    }
    let seconds = sign * (hours * 3600 + minutes * 60);
    let offset = tz::Offset::from_seconds(seconds).ok()?;
    Some(TimeZone::fixed(offset))
}

/// `isValidTimeZone` of `shared/automations.ts`, as far as ICU reads a zone.
pub fn time_zone(name: &str) -> Option<TimeZone> {
    if name.is_empty() {
        return None;
    }
    if let Some(zone) = offset_zone(name) {
        return Some(zone);
    }
    let canonical = short_zone(name).unwrap_or(name);
    if let Ok(zone) = TimeZone::get(canonical) {
        return Some(zone);
    }
    zones_by_lower()
        .get(&canonical.to_ascii_lowercase())
        .cloned()
}

pub fn is_valid_time_zone(name: &str) -> bool {
    time_zone(name).is_some()
}

fn zone_or_utc(name: &str) -> TimeZone {
    time_zone(name).unwrap_or(TimeZone::UTC)
}

/// The zone's UTC offset (ms) at the instant `at`.
fn offset_at(at: i64, zone: &TimeZone) -> Option<i64> {
    let millis = at.div_euclid(1000) * 1000;
    let timestamp = Timestamp::from_millisecond(millis).ok()?;
    Some(i64::from(zone.to_offset(timestamp).seconds()) * 1000)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WallClock {
    pub year: i16,
    pub month: i8,
    pub day: i8,
    pub hour: i8,
    pub minute: i8,
    pub second: i8,
    pub weekday: u8,
}

/// The wall clock in `tz` at the instant `at`.
pub fn wall_clock(at: i64, tz: &str) -> Option<WallClock> {
    let zone = zone_or_utc(tz);
    let seconds = at.div_euclid(1000) * 1000;
    let timestamp = Timestamp::from_millisecond(seconds).ok()?;
    let local = zone.to_offset(timestamp).to_datetime(timestamp);
    Some(WallClock {
        year: local.year(),
        month: local.month(),
        day: local.day(),
        hour: local.hour(),
        minute: local.minute(),
        second: local.second(),
        weekday: local.weekday().to_sunday_zero_offset() as u8,
    })
}

/// The instant a wall-clock time in `tz` happens, with the same resolution as
/// Node around a DST jump: the offset at the UTC guess, corrected once.
pub fn zoned_time(tz: &str, year: i16, month: i8, day: i8, hour: i8, minute: i8) -> Option<i64> {
    let zone = zone_or_utc(tz);
    let naive = civil::DateTime::new(year, month, day, hour, minute, 0, 0).ok()?;
    let guess = naive
        .to_zoned(TimeZone::UTC)
        .ok()?
        .timestamp()
        .as_millisecond();
    let offset = offset_at(guess, &zone)?;
    let result = guess - offset;
    let settled = offset_at(result, &zone)?;
    Some(if settled == offset {
        result
    } else {
        guess - settled
    })
}

/// The next instant strictly after `after` that the schedule fires.
pub fn next_run_at(schedule: &Schedule, after: i64) -> Option<i64> {
    let tz = if is_valid_time_zone(&schedule.tz) {
        schedule.tz.as_str()
    } else {
        DEFAULT_TZ
    };
    let now = wall_clock(after, tz)?;
    let mut date = civil::Date::new(now.year, now.month, now.day).ok()?;
    for _ in 0..=8 {
        let candidate = zoned_time(
            tz,
            date.year(),
            date.month(),
            date.day(),
            schedule.hour as i8,
            schedule.minute as i8,
        )?;
        if candidate > after {
            let weekday = wall_clock(candidate, tz)?.weekday;
            let matches = match schedule.kind {
                ScheduleKind::Daily => true,
                ScheduleKind::Weekdays => weekday != 0 && weekday != 6,
                ScheduleKind::Weekly => weekday == schedule.weekday,
            };
            if matches {
                return Some(candidate);
            }
        }
        date = date.tomorrow().ok()?;
    }
    Some(after + 7 * 86_400_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_non_ascii_offset_as_invalid() {
        assert_eq!(normalize_schedule(&json!({"tz": "+０1"})).tz, "UTC");
    }

    #[test]
    fn normalizes_a_schedule_like_node() {
        let schedule = normalize_schedule(&json!({
            "kind": "nope", "weekday": 9, "hour": "7", "minute": 61, "tz": "Nowhere/Here"
        }));
        assert_eq!(
            schedule,
            Schedule {
                kind: ScheduleKind::Weekly,
                weekday: 1,
                hour: 7,
                minute: 0,
                tz: "UTC".to_owned(),
            }
        );
    }

    #[test]
    fn normalizes_steps_like_node() {
        let steps = normalize_steps(&json!([
            { "type": "pull", "accountId": "act_1", "filter": "everything", "canvasId": "c1" },
            { "type": "agent", "prompt": " Review it ", "roles": ["bogus", "ux", "doop"], "canvasId": "c1" }
        ]))
        .expect("steps");
        assert_eq!(
            steps_values(&steps),
            json!([
                { "id": "s1", "type": "pull", "provider": "meta", "accountId": "act_1", "filter": "active", "canvasId": "c1" },
                { "id": "s2", "type": "agent", "title": "", "prompt": "Review it", "roles": ["ux"], "canvasId": "c1" }
            ])
        );
        assert_eq!(
            normalize_steps(&json!([{ "type": "webhook" }])),
            Err("each step must be a pull, agent task, Slack message or Linear ticket".to_owned())
        );
    }

    #[test]
    fn says_what_is_missing_before_it_can_run() {
        assert_eq!(incomplete_reason(&[], None).as_deref(), Some("Add a step"));
        assert_eq!(
            incomplete_reason(
                &[Step::Agent {
                    id: "s1".to_owned(),
                    title: String::new(),
                    prompt: "x".to_owned(),
                    roles: vec!["doop".to_owned()],
                    canvas_id: String::new(),
                }],
                None
            )
            .as_deref(),
            Some("Pick a canvas for every step")
        );
        assert_eq!(
            incomplete_reason(
                &[Step::Pull {
                    id: "s1".to_owned(),
                    account_id: String::new(),
                    filter: "active".to_owned(),
                    canvas_id: "c".to_owned(),
                }],
                None
            )
            .as_deref(),
            Some("Pick a Meta ad account")
        );
        assert_eq!(
            incomplete_reason(
                &[Step::Agent {
                    id: "s1".to_owned(),
                    title: String::new(),
                    prompt: "x".to_owned(),
                    roles: vec!["doop".to_owned()],
                    canvas_id: "c".to_owned(),
                }],
                None
            ),
            None
        );
    }

    #[test]
    fn a_slack_channel_needs_a_letter_and_a_suffix() {
        let slack = |channel: &str| {
            incomplete_reason(
                &[Step::Slack {
                    id: "s1".to_owned(),
                    canvas_id: "c".to_owned(),
                    channel_id: channel.to_owned(),
                    message: "hi".to_owned(),
                }],
                None,
            )
        };
        assert_eq!(slack("C123"), None);
        assert_eq!(slack("G1"), None);
        assert_eq!(slack("C").as_deref(), Some("Enter a Slack channel ID"));
        assert_eq!(slack("c123").as_deref(), Some("Enter a Slack channel ID"));
    }

    #[test]
    fn fires_next_monday_0900_in_the_zone_not_utc() {
        let schedule = Schedule {
            kind: ScheduleKind::Weekly,
            weekday: 1,
            hour: 9,
            minute: 0,
            tz: "Europe/Berlin".to_owned(),
        };
        let at = next_run_at(&schedule, 1_788_955_200_000).expect("next");
        assert_eq!(at, 1_789_369_200_000);
        let wall = wall_clock(at, "Europe/Berlin").expect("wall");
        assert_eq!((wall.weekday, wall.hour, wall.minute), (1, 9, 0));
    }

    #[test]
    fn same_day_and_weekdays_match_node() {
        let daily = Schedule {
            kind: ScheduleKind::Daily,
            weekday: 0,
            hour: 15,
            minute: 30,
            tz: "UTC".to_owned(),
        };
        assert_eq!(
            next_run_at(&daily, 1_788_955_200_000),
            Some(1_788_967_800_000)
        );
        assert_eq!(
            next_run_at(&daily, 1_788_967_800_000),
            Some(1_789_054_200_000)
        );
        let weekdays = Schedule {
            kind: ScheduleKind::Weekdays,
            weekday: 0,
            hour: 9,
            minute: 0,
            tz: "UTC".to_owned(),
        };
        assert_eq!(
            next_run_at(&weekdays, 1_789_156_800_000),
            Some(1_789_376_400_000)
        );
    }

    #[test]
    fn survives_dst_and_matches_node_for_dst_edges() {
        let schedule = Schedule {
            kind: ScheduleKind::Weekly,
            weekday: 1,
            hour: 9,
            minute: 0,
            tz: "Europe/Berlin".to_owned(),
        };
        assert_eq!(
            next_run_at(&schedule, 1_792_756_800_000),
            Some(1_793_001_600_000)
        );
        assert_eq!(
            zoned_time("Europe/Berlin", 2026, 3, 29, 2, 30),
            Some(1_774_747_800_000)
        );
        assert_eq!(
            zoned_time("Europe/Berlin", 2026, 10, 25, 2, 30),
            Some(1_792_891_800_000)
        );
    }

    #[test]
    fn reads_zone_names_offsets_and_short_names_like_node() {
        for name in [
            "Europe/Berlin",
            "europe/berlin",
            "UTC",
            "utc",
            "Etc/UTC",
            "US/Eastern",
            "+02:00",
            "+02",
            "+0200",
            "-05:30",
            "PST",
            "CET",
            "IST",
            "AET",
            "Mars/Olympus",
            "",
        ] {
            println!("{name}: {}", is_valid_time_zone(name));
        }
        assert!(is_valid_time_zone("europe/berlin"));
        assert!(is_valid_time_zone("+02:00"));
        assert!(is_valid_time_zone("PST"));
        assert!(!is_valid_time_zone("Mars/Olympus"));
        assert!(!is_valid_time_zone("+24:00"));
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
    fn parses_input_like_node() {
        let parsed = parse_input(&json!({
            "name": "  Friday ",
            "schedule": { "kind": "weekly", "weekday": 5, "hour": 16, "minute": 0, "tz": "Europe/Berlin" },
            "steps": []
        }))
        .expect("parsed");
        assert_eq!(parsed.name, "Friday");
        assert_eq!(parsed.trigger, Trigger::Schedule);
        assert_eq!(parsed.schedule.weekday, 5);
        assert!(parsed.enabled);
        assert_eq!(
            parse_input(&json!({ "name": "   " })),
            Err("name is required".to_owned())
        );
        assert_eq!(
            parse_input(&json!({ "trigger": null })),
            Err("Choose a schedule or approval trigger".to_owned())
        );
    }
}
