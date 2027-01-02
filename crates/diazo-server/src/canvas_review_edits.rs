//! Review Ink in the canvas owner (DIA-206): draft marks, their reviews,
//! sending a review to the agents, and settling a mark when its thread is
//! resolved. The rules and stored shapes follow `server/reviewInput.ts`,
//! `server/actions.ts` and `shared/reviewInk.ts`.

use serde_json::Value;

use crate::{
    canvas_content_edits::{
        ContentApplied, ContentFailure, ContentKind, annotation_sync, comment_message,
        comment_upsert_step, comments_sync, empty_comment, insert_comment, next_comment_at,
        window_comment_index,
    },
    canvas_edits::{RouteActor, Step, canvas_touch, frame_updated_steps, message_frame},
    canvas_state::{
        CanvasComment, CanvasReview, CanvasState, Status, approval_category, clears_status,
        comment_json, first_of_category, frame_json, frame_status_of, is_mark,
        is_reopened_approval, js_trim, review_json, status_record_json,
    },
    database::Param,
    jsjson::JsValue,
    workspaces::random_id,
};

const REVIEW_UPSERT: &str = include_str!("../queries/canvas_edit_review_upsert.sql");
const REVIEW_DELETE: &str = include_str!("../queries/canvas_edit_review_delete.sql");
const COMMENT_DELETE: &str = include_str!("../queries/canvas_edit_comment_delete.sql");

const MAX_STROKES: usize = 40;
const MAX_POINTS: usize = 2_000;
const MAX_TARGETS: usize = 12;
const MAX_REFS: usize = 8;
const MAX_NOTE: usize = 2_000;
const MAX_TEXT: usize = 300;

pub(crate) enum ReviewAction {
    AddMark {
        body: Value,
        from: String,
        user_id: String,
    },
    UpdateMark {
        id: String,
        body: Value,
        user_id: String,
    },
    DeleteMark {
        id: String,
        user_id: String,
    },
    SendReview {
        review_id: String,
        by: String,
        user_id: String,
    },
}

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy)]
struct InkBox {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone)]
struct Stroke {
    kind: &'static str,
    points: Vec<Point>,
}

struct ParsedMark {
    page_id: String,
    color: String,
    ink: JsValue,
    intent: Option<String>,
    targets: JsValue,
    refs: JsValue,
    note: Option<String>,
    pin_x: f64,
    pin_y: f64,
}

fn text_param(value: &str) -> Param {
    Param::Text(value.to_owned())
}

fn bigint_param(value: i64) -> Param {
    Param::Bigint(value)
}

fn nullable_text(value: Option<String>) -> Param {
    Param::NullableText(value)
}

fn finite(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64().filter(|number| number.is_finite()),
        _ => None,
    }
}

fn js_round(value: f64) -> f64 {
    let rounded = (value + 0.5).floor();
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn round2(value: f64) -> f64 {
    let rounded = js_round(value * 100.0) / 100.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn round_box(boxed: InkBox) -> InkBox {
    InkBox {
        x: js_round(boxed.x),
        y: js_round(boxed.y),
        width: js_round(boxed.width),
        height: js_round(boxed.height),
    }
}

fn box_of(points: &[Point]) -> InkBox {
    let Some(first) = points.first() else {
        return InkBox {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
        };
    };
    let mut min_x = first.x;
    let mut min_y = first.y;
    let mut max_x = first.x;
    let mut max_y = first.y;
    for point in points.iter().skip(1) {
        min_x = min_x.min(point.x);
        min_y = min_y.min(point.y);
        max_x = max_x.max(point.x);
        max_y = max_y.max(point.y);
    }
    InkBox {
        x: min_x,
        y: min_y,
        width: max_x - min_x,
        height: max_y - min_y,
    }
}

fn union_box(points: &[Point]) -> InkBox {
    box_of(points)
}

fn distance_to_segment(point: Point, a: Point, b: Point) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length = dx * dx + dy * dy;
    let t = if length == 0.0 {
        0.0
    } else {
        (((point.x - a.x) * dx + (point.y - a.y) * dy) / length).clamp(0.0, 1.0)
    };
    (point.x - (a.x + t * dx)).hypot(point.y - (a.y + t * dy))
}

/// Ramer-Douglas-Peucker, as `simplifyStroke` in shared/reviewInk.ts.
fn simplify_stroke(points: &[Point], tolerance: f64) -> Vec<Point> {
    if points.len() <= 2 {
        return points
            .iter()
            .map(|point| Point {
                x: point.x,
                y: point.y,
            })
            .collect();
    }
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[points.len() - 1] = true;
    let mut stack: Vec<(usize, usize)> = vec![(0, points.len() - 1)];
    while let Some((first, last)) = stack.pop() {
        let mut farthest: Option<usize> = None;
        let mut distance = tolerance;
        for index in (first + 1)..last {
            let found = distance_to_segment(points[index], points[first], points[last]);
            if found > distance {
                distance = found;
                farthest = Some(index);
            }
        }
        if let Some(farthest) = farthest {
            keep[farthest] = true;
            stack.push((first, farthest));
            stack.push((farthest, last));
        }
    }
    points
        .iter()
        .zip(keep)
        .filter(|(_, kept)| *kept)
        .map(|(point, _)| Point {
            x: round2(point.x),
            y: round2(point.y),
        })
        .collect()
}

fn point_js(point: &Point) -> JsValue {
    JsValue::object(vec![
        ("x", JsValue::from(point.x)),
        ("y", JsValue::from(point.y)),
    ])
}

fn box_js(boxed: &InkBox) -> JsValue {
    JsValue::object(vec![
        ("x", JsValue::from(boxed.x)),
        ("y", JsValue::from(boxed.y)),
        ("width", JsValue::from(boxed.width)),
        ("height", JsValue::from(boxed.height)),
    ])
}

fn stroke_js(stroke: &Stroke) -> JsValue {
    JsValue::object(vec![
        ("kind", JsValue::from(stroke.kind)),
        (
            "points",
            JsValue::Array(stroke.points.iter().map(point_js).collect()),
        ),
    ])
}

fn parse_point(value: &Value) -> Option<Point> {
    let record = value.as_object()?;
    let x = finite(record.get("x")?)?;
    let y = finite(record.get("y")?)?;
    Some(Point { x, y })
}

fn parse_box(value: &Value) -> Option<InkBox> {
    let record = value.as_object()?;
    let x = finite(record.get("x")?)?;
    let y = finite(record.get("y")?)?;
    let width = finite(record.get("width")?)?;
    let height = finite(record.get("height")?)?;
    if width < 0.0 || height < 0.0 {
        return None;
    }
    Some(round_box(InkBox {
        x,
        y,
        width,
        height,
    }))
}

fn parse_stroke(value: &Value) -> Option<Stroke> {
    let record = value.as_object()?;
    let kind = match record.get("kind")?.as_str()? {
        "pen" => "pen",
        "arrow" => "arrow",
        _ => return None,
    };
    let raw_points = record.get("points")?.as_array()?;
    if raw_points.is_empty() || raw_points.len() > MAX_POINTS {
        return None;
    }
    let mut points = Vec::with_capacity(raw_points.len());
    for raw in raw_points {
        points.push(parse_point(raw)?);
    }
    if kind == "arrow" {
        let first = points[0];
        let last = *points.last()?;
        return Some(Stroke {
            kind,
            points: vec![first, last],
        });
    }
    Some(Stroke {
        kind,
        points: simplify_stroke(&points, 0.75),
    })
}

fn slice_utf16(value: &str, max_units: usize) -> &str {
    let mut units = 0;
    let mut end = 0;
    for (index, letter) in value.char_indices() {
        let width = letter.len_utf16();
        if units + width > max_units {
            break;
        }
        units += width;
        end = index + letter.len_utf8();
    }
    &value[..end]
}

fn short_text(value: Option<&Value>) -> Option<String> {
    let raw = value?.as_str()?;
    let trimmed = js_trim(raw);
    (!trimmed.is_empty()).then(|| slice_utf16(trimmed, MAX_TEXT).to_owned())
}

fn frame_exists(state: &CanvasState, id: &str) -> bool {
    state.frames.iter().any(|frame| frame.id == id)
}

fn parse_target(value: &Value, state: &CanvasState) -> Option<JsValue> {
    let record = value.as_object()?;
    let frame_id = record.get("frameId")?.as_str()?;
    if !frame_exists(state, frame_id) {
        return None;
    }
    let kind = match record.get("kind")?.as_str()? {
        kind @ ("element" | "image-region") => kind,
        _ => return None,
    };
    let relation = match record.get("relation")?.as_str()? {
        relation @ ("encloses" | "crosses" | "points") => relation,
        _ => return None,
    };
    let bbox = parse_box(record.get("bbox")?)?;
    let element_id = short_text(record.get("elementId"));
    let selector = short_text(record.get("selector"));
    let tag = short_text(record.get("tag"));
    let text = short_text(record.get("text"));
    let mut fields = vec![
        ("frameId", JsValue::from(frame_id)),
        ("kind", JsValue::from(kind)),
        ("relation", JsValue::from(relation)),
    ];
    if let Some(element_id) = element_id {
        fields.push(("elementId", JsValue::from(element_id)));
    } else if let Some(selector) = selector {
        fields.push(("selector", JsValue::from(selector)));
    }
    if let Some(tag) = tag {
        fields.push((
            "tag",
            JsValue::from(slice_utf16(&tag.to_lowercase(), 40).to_owned()),
        ));
    }
    if let Some(text) = text {
        fields.push(("text", JsValue::from(slice_utf16(&text, 80).to_owned())));
    }
    fields.push(("bbox", box_js(&bbox)));
    Some(JsValue::object(fields))
}

fn parse_ref(value: &Value, state: &CanvasState) -> Option<JsValue> {
    let record = value.as_object()?;
    let frame_id = record.get("frameId")?.as_str()?;
    if !frame_exists(state, frame_id) {
        return None;
    }
    let region = parse_box(record.get("region")?)?;
    let mut fields = vec![
        ("frameId", JsValue::from(frame_id)),
        ("region", box_js(&region)),
    ];
    if matches!(record.get("image"), Some(Value::Bool(true))) {
        fields.push(("image", JsValue::Bool(true)));
    }
    Some(JsValue::object(fields))
}

fn intent_of_color(color: &str) -> &'static str {
    match color {
        "red" => "fix",
        "green" => "keep",
        _ => "idea",
    }
}

fn parse_mark_input(body: &Value, state: &CanvasState) -> Result<ParsedMark, String> {
    let record = body.as_object().ok_or_else(|| "body required".to_owned())?;
    let page_id = match record.get("pageId").and_then(Value::as_str) {
        Some(page_id) if !page_id.is_empty() => page_id.to_owned(),
        _ => return Err("pageId required".to_owned()),
    };
    let color = match record.get("color").and_then(Value::as_str) {
        Some(color @ ("red" | "green" | "blue")) => color,
        _ => return Err("color must be red, green or blue".to_owned()),
    };
    let raw_strokes = match record.get("strokes").and_then(Value::as_array) {
        Some(strokes) if !strokes.is_empty() && strokes.len() <= MAX_STROKES => strokes,
        _ => return Err(format!("strokes must hold 1 to {MAX_STROKES} strokes")),
    };
    let mut strokes = Vec::with_capacity(raw_strokes.len());
    for raw in raw_strokes {
        let Some(stroke) = parse_stroke(raw) else {
            return Err("every stroke needs a kind (pen or arrow) and points".to_owned());
        };
        strokes.push(stroke);
    }
    if let Some(intent) = record.get("intent")
        && !matches!(intent.as_str(), Some("fix" | "keep" | "idea"))
    {
        return Err("intent must be fix, keep or idea".to_owned());
    }
    if let Some(note) = record.get("note")
        && !note.is_string()
    {
        return Err("note must be text".to_owned());
    }
    let frame = match record.get("frameId") {
        None => None,
        Some(value) => {
            let Some(id) = value.as_str() else {
                return Err("frame not found on this canvas".to_owned());
            };
            match state.frames.iter().find(|frame| frame.id == id) {
                Some(frame) => Some(frame),
                None => return Err("frame not found on this canvas".to_owned()),
            }
        }
    };
    let all_points: Vec<Point> = strokes
        .iter()
        .flat_map(|stroke| stroke.points.iter().copied())
        .collect();
    let bbox = round_box(union_box(&all_points));
    let local = frame.map(|frame| {
        strokes
            .iter()
            .map(|stroke| {
                stroke
                    .points
                    .iter()
                    .map(|point| Point {
                        x: round2(point.x - frame.x),
                        y: round2(point.y - frame.y),
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>()
    });
    let mut ink_fields = vec![
        ("color", JsValue::from(color)),
        (
            "strokes",
            JsValue::Array(strokes.iter().map(stroke_js).collect()),
        ),
        ("bbox", box_js(&bbox)),
    ];
    if let (Some(frame), Some(local)) = (frame, &local) {
        ink_fields.push(("frameId", JsValue::from(frame.id.clone())));
        ink_fields.push(("frameVersion", JsValue::from(frame.updated_at)));
        ink_fields.push((
            "local",
            JsValue::Array(
                local
                    .iter()
                    .map(|points| JsValue::Array(points.iter().map(point_js).collect()))
                    .collect(),
            ),
        ));
        let local_points: Vec<Point> = local
            .iter()
            .flat_map(|points| points.iter().copied())
            .collect();
        ink_fields.push(("localBbox", box_js(&round_box(union_box(&local_points)))));
    }
    let ink = JsValue::object(ink_fields);
    let targets = record
        .get("targets")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(MAX_TARGETS)
                .filter_map(|item| parse_target(item, state))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let refs = record
        .get("refs")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(MAX_REFS)
                .filter_map(|item| parse_ref(item, state))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(ParsedMark {
        page_id,
        color: color.to_owned(),
        ink,
        intent: record
            .get("intent")
            .and_then(Value::as_str)
            .map(str::to_owned),
        targets: JsValue::Array(targets),
        refs: JsValue::Array(refs),
        note: record
            .get("note")
            .and_then(Value::as_str)
            .map(|note| slice_utf16(note, MAX_NOTE).to_owned()),
        pin_x: bbox.x,
        pin_y: bbox.y,
    })
}

fn parse_mark_patch(body: &Value) -> Result<(Option<String>, Option<String>), String> {
    let record = body.as_object().ok_or_else(|| "body required".to_owned())?;
    let note = match record.get("note") {
        None => None,
        Some(Value::String(note)) => Some(slice_utf16(note, MAX_NOTE).to_owned()),
        Some(_) => return Err("note must be text".to_owned()),
    };
    let intent = match record.get("intent") {
        None => None,
        Some(Value::String(intent)) if matches!(intent.as_str(), "fix" | "keep" | "idea") => {
            Some(intent.clone())
        }
        Some(_) => return Err("intent must be fix, keep or idea".to_owned()),
    };
    if note.is_none() && intent.is_none() {
        return Err("note or intent required".to_owned());
    }
    Ok((note, intent))
}

fn review_upsert_step(review: &CanvasReview) -> Step {
    (
        REVIEW_UPSERT,
        vec![
            text_param(&review.id),
            text_param(&review.canvas_id),
            text_param(&review.page_id),
            text_param(&review.status),
            text_param(&review.author_name),
            nullable_text(review.author_user_id.clone()),
            bigint_param(review.created_at),
            Param::NullableBigint(review.sent_at),
            Param::NullableBigint(review.done_at),
        ],
    )
}

fn review_delete_step(id: &str) -> Step {
    (REVIEW_DELETE, vec![text_param(id)])
}

fn review_message(review: &CanvasReview) -> String {
    JsValue::object(vec![
        ("type", JsValue::from("review")),
        ("review", review_json(review)),
    ])
    .to_json()
}

fn review_sync(review: &CanvasReview, created: bool) -> String {
    let mut fields = vec![
        ("kind", JsValue::from("review-changed")),
        ("canvasId", JsValue::from(review.canvas_id.clone())),
        ("review", review_json(review)),
    ];
    if created {
        fields.push(("created", JsValue::Bool(true)));
    }
    JsValue::object(fields).to_json()
}

fn review_removed_sync(canvas: &str, id: &str) -> String {
    JsValue::object(vec![
        ("kind", JsValue::from("review-removed")),
        ("canvasId", JsValue::from(canvas)),
        ("reviewId", JsValue::from(id)),
    ])
    .to_json()
}

fn comments_removed_sync(canvas: &str, ids: &[String]) -> String {
    JsValue::object(vec![
        ("kind", JsValue::from("comments-removed")),
        ("canvasId", JsValue::from(canvas)),
        (
            "commentIds",
            JsValue::Array(ids.iter().map(|id| JsValue::from(id.clone())).collect()),
        ),
    ])
    .to_json()
}

fn mark_note(mark: &CanvasComment) -> String {
    mark.text.clone()
}

fn mark_intent(mark: &CanvasComment) -> Option<&str> {
    mark.intent.as_deref()
}

fn mark_frame_id(mark: &CanvasComment) -> Option<String> {
    mark.ink
        .as_ref()?
        .get("frameId")?
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

const MENTION_ROLES: [(&str, &[&str]); 6] = [
    ("Diazo", &["doop", "diazo", "design", "designer"]),
    ("UX Lead", &["ux", "uxlead", "usability"]),
    ("Copywriter", &["copy", "copywriter", "content", "words"]),
    (
        "Brand Compliance",
        &["brand", "brandcompliance", "branding"],
    ),
    ("Accessibility", &["a11y", "accessibility", "accessible"]),
    ("Visual Polish", &["polish", "visualpolish", "detail"]),
];

/// The first resident role a piece of text @mentions, as `mentionedRole`.
fn mentioned_role_name(text: &str) -> Option<&'static str> {
    let haystack = text.to_ascii_lowercase();
    let bytes = haystack.as_bytes();
    let mut best: Option<(usize, &'static str)> = None;
    for (name, mentions) in MENTION_ROLES {
        let mut first: Option<usize> = None;
        for mention in mentions {
            let needle = format!("@{mention}");
            let mut from = 0;
            while let Some(offset) = haystack[from..].find(&needle) {
                let at = from + offset;
                let end = at + needle.len();
                if end >= bytes.len() || !is_word_byte(bytes[end]) {
                    if first.is_none_or(|old| at < old) {
                        first = Some(at);
                    }
                    break;
                }
                from = end;
            }
        }
        if let Some(at) = first
            && best.is_none_or(|(old, _)| at < old)
        {
            best = Some((at, name));
        }
    }
    best.map(|(_, name)| name)
}

fn canvas_statuses(state: &CanvasState) -> Vec<Status> {
    state
        .frame_statuses
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = item.get("id")?.as_str()?.to_owned();
                    let name = item.get("name")?.as_str()?.to_owned();
                    let color = item.get("color")?.as_str()?.to_owned();
                    let category = match item.get("category")?.as_str()? {
                        "draft" => "draft",
                        "review" => "review",
                        "approved" => "approved",
                        "done" => "done",
                        _ => "draft",
                    };
                    Some((id, name, color, category))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn changes_requested_status(statuses: &[Status]) -> Status {
    if let Some(found) = statuses
        .iter()
        .find(|status| status.3 == "draft" && status.0 == "changes")
    {
        return found.clone();
    }
    if let Some(last) = statuses.iter().rev().find(|status| status.3 == "draft") {
        return last.clone();
    }
    first_of_category(statuses, "draft")
}

#[allow(
    clippy::too_many_arguments,
    reason = "the frame status write and its change log"
)]
fn apply_frame_status(
    next: &mut CanvasState,
    frame_index: usize,
    target: &Status,
    user_id: &str,
    user_name: &str,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
) {
    let statuses = canvas_statuses(next);
    let before = next.frames[frame_index].clone();
    let before_status = frame_status_of(&before.approval, &statuses);
    if before_status.0 == target.0 && !is_reopened_approval(&before.approval) {
        return;
    }
    let actor = RouteActor {
        name: user_name.to_owned(),
        kind: "user",
        run_id: None,
        client_id: None,
    };
    let at = now.max(before.updated_at + 1);
    let mut frame = before.clone();
    frame.approval = if clears_status(target, &statuses) {
        JsValue::Null
    } else {
        status_record_json(target, user_name, user_id, at, before.updated_at).canonical()
    };
    frame.updated_at = at;
    frame.updated_by = actor.name.clone();
    steps.extend(frame_updated_steps(&frame));
    steps.push(canvas_touch(&frame.canvas_id, at));
    next.frames[frame_index] = frame.clone();
    next.updated_at = at;
    messages.push(message_frame(
        "frame:updated",
        frame_json(&frame, None, ""),
        &actor,
    ));
}

#[allow(
    clippy::too_many_arguments,
    reason = "a settled mark's review and frame follow the closed thread"
)]
pub(crate) fn settle_mark(
    next: &mut CanvasState,
    mark: &CanvasComment,
    by: &str,
    user_id: &str,
    now: i64,
    steps: &mut Vec<Step>,
    messages: &mut Vec<String>,
    sync: &mut Vec<String>,
) {
    let Some(review_id) = mark.review_id.clone() else {
        return;
    };
    let review_index = next
        .reviews
        .iter()
        .position(|review| review.id == review_id);
    if let Some(review_index) = review_index
        && next.reviews[review_index].status == "sent"
    {
        let remaining = next.comments.iter().any(|comment| {
            is_mark(comment)
                && comment.review_id.as_deref() == Some(review_id.as_str())
                && comment.resolved_at.is_none()
        });
        if !remaining {
            let review = &mut next.reviews[review_index];
            review.status = "done".to_owned();
            review.done_at = Some(now);
            let review = review.clone();
            steps.push(review_upsert_step(&review));
            messages.push(review_message(&review));
            sync.push(review_sync(&review, false));
        }
    }
    let status = next
        .reviews
        .iter()
        .find(|review| review.id == review_id)
        .map(|review| review.status.clone())
        .unwrap_or_default();
    if status == "draft" {
        return;
    }
    let Some(frame_id) = mark_frame_id(mark) else {
        return;
    };
    let Some(frame_index) = next.frames.iter().position(|frame| frame.id == frame_id) else {
        return;
    };
    let open_on_frame = next.comments.iter().any(|comment| {
        is_mark(comment)
            && mark_frame_id(comment).as_deref() == Some(frame_id.as_str())
            && comment.resolved_at.is_none()
            && comment.review_id.as_deref().is_some_and(|id| {
                next.reviews
                    .iter()
                    .any(|review| review.id == id && review.status == "sent")
            })
    });
    if open_on_frame {
        return;
    }
    if approval_category(&next.frames[frame_index].approval) != "draft" {
        return;
    }
    let statuses = canvas_statuses(next);
    let target = first_of_category(&statuses, "review");
    apply_frame_status(
        next,
        frame_index,
        &target,
        user_id,
        by,
        now,
        steps,
        messages,
    );
}

fn apply_add_mark(
    next: &mut CanvasState,
    body: &Value,
    from: &str,
    user_id: &str,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let input = parse_mark_input(body, next).map_err(ContentFailure::Invalid)?;
    if !next.pages.ids.iter().any(|page| page == &input.page_id) {
        return Err(ContentFailure::Invalid("page not found".to_owned()));
    }
    let mut steps = Vec::new();
    let mut messages = Vec::new();
    let mut sync = Vec::new();
    let existing = next.reviews.iter().position(|review| {
        review.status == "draft"
            && review.page_id == input.page_id
            && if !user_id.is_empty() {
                review.author_user_id.as_deref() == Some(user_id)
            } else {
                review.author_user_id.is_none() && review.author_name == from
            }
    });
    let review = if let Some(index) = existing {
        next.reviews[index].clone()
    } else {
        let review = CanvasReview {
            id: random_id::<10>().map_err(|_| ContentFailure::Random)?,
            canvas_id: next.id.clone(),
            page_id: input.page_id.clone(),
            status: "draft".to_owned(),
            author_name: from.to_owned(),
            author_user_id: (!user_id.is_empty()).then(|| user_id.to_owned()),
            created_at: now,
            sent_at: None,
            done_at: None,
        };
        next.reviews.insert(0, review.clone());
        steps.push(review_upsert_step(&review));
        messages.push(review_message(&review));
        sync.push(review_sync(&review, true));
        review
    };
    let note = input
        .note
        .as_deref()
        .map(js_trim)
        .unwrap_or_default()
        .to_owned();
    let id = random_id::<8>().map_err(|_| ContentFailure::Random)?;
    let at = next_comment_at(next, now);
    let mut mark = empty_comment(id, &next.id, from, user_id, &note, at);
    mark.page_id = Some(input.page_id.clone());
    mark.x = Some(js_round(input.pin_x));
    mark.y = Some(js_round(input.pin_y));
    mark.ink = Some(input.ink);
    mark.intent = Some(
        input
            .intent
            .unwrap_or_else(|| intent_of_color(&input.color).to_owned()),
    );
    mark.targets = Some(input.targets);
    mark.refs = Some(input.refs);
    mark.review_id = Some(review.id.clone());
    let json = comment_json(&mark);
    steps.push(comment_upsert_step(&mark));
    messages.push(comment_message(&json));
    sync.push(annotation_sync(&next.id, Some(&json), None));
    insert_comment(next, mark);
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: json.to_json(),
        kind: ContentKind::Json { read: false },
        messages,
        sync,
    })
}

fn draft_mark_index(next: &CanvasState, id: &str, user_id: &str) -> Result<usize, ContentFailure> {
    let Some(index) = window_comment_index(next, id) else {
        return Err(ContentFailure::NotFound("mark not found".to_owned()));
    };
    let comment = &next.comments[index];
    let draft = is_mark(comment)
        && comment.review_id.as_deref().is_some_and(|review_id| {
            next.reviews
                .iter()
                .any(|review| review.id == review_id && review.status == "draft")
        });
    if !draft {
        return Err(ContentFailure::Conflict(
            "only a mark of a review not yet sent can change".to_owned(),
        ));
    }
    if comment.from_user_id.as_deref() != Some(user_id) {
        return Err(ContentFailure::Forbidden(
            "only the person who drew a mark can change it".to_owned(),
        ));
    }
    Ok(index)
}

fn apply_update_mark(
    next: &mut CanvasState,
    id: &str,
    body: &Value,
    user_id: &str,
) -> Result<ContentApplied, ContentFailure> {
    let index = draft_mark_index(next, id, user_id)?;
    let (note, intent) = parse_mark_patch(body).map_err(ContentFailure::Invalid)?;
    let comment = &mut next.comments[index];
    if let Some(note) = note {
        comment.text = js_trim(&note).to_owned();
    }
    if let Some(intent) = intent {
        comment.intent = Some(intent);
    }
    let json = comment_json(comment);
    let step = comment_upsert_step(comment);
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps: vec![step],
        body: json.to_json(),
        kind: ContentKind::Json { read: false },
        messages: vec![comment_message(&json)],
        sync: vec![comments_sync(&next.id, std::slice::from_ref(&json))],
    })
}

fn apply_delete_mark(
    next: &mut CanvasState,
    id: &str,
    user_id: &str,
) -> Result<ContentApplied, ContentFailure> {
    let index = draft_mark_index(next, id, user_id)?;
    let mark = next.comments[index].clone();
    let review_id = mark.review_id.clone().ok_or_else(|| {
        ContentFailure::Conflict("only a mark of a review not yet sent can change".to_owned())
    })?;
    let gone: Vec<String> = next
        .comments
        .iter()
        .filter(|comment| {
            comment.id == mark.id || comment.parent_id.as_deref() == Some(mark.id.as_str())
        })
        .map(|comment| comment.id.clone())
        .collect();
    next.comments.retain(|comment| !gone.contains(&comment.id));
    let mut steps: Vec<Step> = gone
        .iter()
        .map(|id| (COMMENT_DELETE, vec![text_param(id)]))
        .collect();
    let messages: Vec<String> = gone
        .iter()
        .map(|id| {
            JsValue::object(vec![
                ("type", JsValue::from("comment:deleted")),
                ("id", JsValue::from(id.clone())),
            ])
            .to_json()
        })
        .collect();
    let mut sync = vec![comments_removed_sync(&next.id, &gone)];
    let remaining = next
        .comments
        .iter()
        .filter(|comment| {
            is_mark(comment) && comment.review_id.as_deref() == Some(review_id.as_str())
        })
        .count();
    if remaining == 0
        && let Some(position) = next
            .reviews
            .iter()
            .position(|review| review.id == review_id)
    {
        next.reviews.remove(position);
        steps.push(review_delete_step(&review_id));
        sync.push(review_removed_sync(&next.id, &review_id));
    }
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: "{\"ok\":true}".to_owned(),
        kind: ContentKind::Json { read: false },
        messages,
        sync,
    })
}

fn apply_send_review(
    next: &mut CanvasState,
    review_id: &str,
    by: &str,
    user_id: &str,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    let Some(review_index) = next
        .reviews
        .iter()
        .position(|review| review.id == review_id)
    else {
        return Err(ContentFailure::NotFound("review not found".to_owned()));
    };
    let mut review = next.reviews[review_index].clone();
    if review.author_user_id.as_deref() != Some(user_id) {
        return Err(ContentFailure::Forbidden(
            "only its author can send a review".to_owned(),
        ));
    }
    if review.status != "draft" {
        return Err(ContentFailure::Conflict(
            "this review was already sent".to_owned(),
        ));
    }
    let mut marks: Vec<usize> = next
        .comments
        .iter()
        .enumerate()
        .filter(|(_, comment)| is_mark(comment) && comment.review_id.as_deref() == Some(review_id))
        .map(|(index, _)| index)
        .collect();
    if marks.is_empty() {
        return Err(ContentFailure::Invalid(
            "a review needs at least one mark".to_owned(),
        ));
    }
    marks.sort_by_key(|index| next.comments[*index].at);
    review.status = "sent".to_owned();
    review.sent_at = Some(now);
    next.reviews[review_index] = review.clone();
    let mut steps = vec![review_upsert_step(&review)];
    let mut messages = vec![review_message(&review)];
    let mut sync = vec![review_sync(&review, false)];
    let mut updated = Vec::new();
    for &index in &marks {
        let mark = &mut next.comments[index];
        mark.for_agent = true;
        if let Some(name) = mentioned_role_name(&mark_note(mark)) {
            mark.target_agent = Some(name.to_owned());
        }
        let json = comment_json(mark);
        steps.push(comment_upsert_step(mark));
        messages.push(comment_message(&json));
        updated.push(json);
    }
    sync.push(comments_sync(&next.id, &updated));
    let mut frame_ids: Vec<String> = Vec::new();
    for &index in &marks {
        let mark = &next.comments[index];
        if mark_intent(mark) == Some("fix")
            && let Some(frame_id) = mark_frame_id(mark)
            && !frame_ids.contains(&frame_id)
        {
            frame_ids.push(frame_id);
        }
    }
    let statuses = canvas_statuses(next);
    let target = changes_requested_status(&statuses);
    for frame_id in frame_ids {
        let Some(frame_index) = next.frames.iter().position(|frame| frame.id == frame_id) else {
            continue;
        };
        apply_frame_status(
            next,
            frame_index,
            &target,
            user_id,
            by,
            now,
            &mut steps,
            &mut messages,
        );
    }
    Ok(ContentApplied {
        state: Some(next.clone()),
        steps,
        body: review_json(&review).to_json(),
        kind: ContentKind::Json { read: false },
        messages,
        sync,
    })
}

pub(crate) fn apply_review_action(
    next: &mut CanvasState,
    action: &ReviewAction,
    now: i64,
) -> Result<ContentApplied, ContentFailure> {
    match action {
        ReviewAction::AddMark {
            body,
            from,
            user_id,
        } => apply_add_mark(next, body, from, user_id, now),
        ReviewAction::UpdateMark { id, body, user_id } => {
            apply_update_mark(next, id, body, user_id)
        }
        ReviewAction::DeleteMark { id, user_id } => apply_delete_mark(next, id, user_id),
        ReviewAction::SendReview {
            review_id,
            by,
            user_id,
        } => apply_send_review(next, review_id, by, user_id, now),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_first_mentioned_role() {
        assert_eq!(
            mentioned_role_name("@brand bigger title"),
            Some("Brand Compliance")
        );
        assert_eq!(mentioned_role_name("ask @ux then @copy"), Some("UX Lead"));
        assert_eq!(mentioned_role_name("@doop please look"), Some("Diazo"));
        assert_eq!(mentioned_role_name("plain words"), None);
        assert_eq!(mentioned_role_name("@designing is not a mention"), None);
    }
}
