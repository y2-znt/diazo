//! Public component reads served by the canvas owner (DIA-62): the components
//! of a canvas and the other canvases this person can import components from.
//! Only mounted behind the local trial `DIAZO_TEST_CANVAS_OWNER=1` or
//! `CANVAS_OWNER=rust`.

use std::{collections::HashMap, error::Error, sync::Arc};

use axum::{
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use tokio_postgres::Row;

use crate::{
    canvas_access::{CanvasAccess, Role},
    canvas_owner::{CanvasOwner, OwnerCanvasRead, error_response, error_with_role},
    canvas_state::js_trim,
    database::{Database, reasons},
    element_ids::{TemplateElement, template_elements},
    express_route,
    jsjson::JsValue,
    json::Json,
    node::AWAY,
};

type Failure = Box<dyn Error + Send + Sync>;

const COMPONENT_REV: &str = include_str!("../queries/canvas_component_rev.sql");
const LIBRARIES: &str = include_str!("../queries/canvas_component_libraries.sql");

const PRIVATE: &str = "this canvas is private — ask the owner for access";
const ROLE_DENIED_EDIT: &str =
    "you can view this canvas but not edit it — ask the owner for edit access";

const INSTANCE_ATTR: &str = "data-doop-instance";
const PART_ATTR: &str = "data-doop-part";
const SLOT_ATTR: &str = "data-doop-slot";
const BIND_ATTR: &str = "data-doop-prop";

pub struct ComponentRoutes {
    owner: Arc<CanvasOwner>,
    access: Arc<CanvasAccess>,
    database: Arc<Database>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Asked {
    Components(String),
    Libraries(String),
}

impl Asked {
    fn canvas(&self) -> &str {
        match self {
            Self::Components(canvas) | Self::Libraries(canvas) => canvas,
        }
    }
}

pub(crate) fn asked(method: &Method, uri: &Uri) -> Option<Asked> {
    if method != Method::GET {
        return None;
    }
    let parts = express_route::segments(uri)?;
    let [api, canvases, canvas, last] = parts.as_slice() else {
        return None;
    };
    if !express_route::literal(api, "api") || !express_route::literal(canvases, "canvases") {
        return None;
    }
    let canvas = express_route::param(canvas)?;
    if express_route::literal(last, "components") {
        Some(Asked::Components(canvas))
    } else if express_route::literal(last, "component-libraries") {
        Some(Asked::Libraries(canvas))
    } else {
        None
    }
}

impl ComponentRoutes {
    pub fn new(
        owner: Arc<CanvasOwner>,
        access: Arc<CanvasAccess>,
        database: Arc<Database>,
    ) -> Self {
        Self {
            owner,
            access,
            database,
        }
    }

    pub(crate) async fn answer(&self, asked: Asked, headers: &HeaderMap) -> Response {
        let canvas = asked.canvas().to_owned();
        let need = match asked {
            Asked::Components(_) => Role::View,
            Asked::Libraries(_) => Role::Edit,
        };
        let door = match self.access.canvas_door(headers, &canvas).await {
            Ok(Some(door)) => door,
            Ok(None) => {
                return error_response(headers, StatusCode::UNAUTHORIZED, "unauthorized").await;
            }
            Err(error) => {
                eprintln!("canvas component route auth failed: {}", reasons(&*error));
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        if !door.exists {
            return error_response(headers, StatusCode::NOT_FOUND, "not found").await;
        }
        let Some(role) = door.role() else {
            return error_response(headers, StatusCode::FORBIDDEN, PRIVATE).await;
        };
        if !role.allows(need) {
            return error_with_role(headers, ROLE_DENIED_EDIT, role.as_str()).await;
        }
        let text = match self.owner.read_canvas(&canvas, None, role.as_str()).await {
            OwnerCanvasRead::Answer(text) => text,
            OwnerCanvasRead::Missing | OwnerCanvasRead::PageNotFound => {
                return error_response(headers, StatusCode::NOT_FOUND, "not found").await;
            }
            OwnerCanvasRead::Refused(_) | OwnerCanvasRead::Unavailable => {
                return error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await;
            }
        };
        let state = match JsValue::from_jsonb(&text) {
            Ok(state) => state,
            Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
        let body = match asked {
            Asked::Components(_) => self.components(&state).await,
            Asked::Libraries(_) => self.libraries(&canvas, &door.viewer.user_id).await,
        };
        match body {
            Ok(body) => match Json::from_text(body.to_json()) {
                Ok(json) => json.answer_status(headers, StatusCode::OK).await,
                Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            },
            Err(error) => {
                eprintln!("canvas component read failed: {}", reasons(&*error));
                error_response(headers, StatusCode::SERVICE_UNAVAILABLE, AWAY).await
            }
        }
    }

    async fn components(&self, canvas: &JsValue) -> Result<JsValue, Failure> {
        let components = components_of(canvas);
        let mut origin_revs: HashMap<(String, String), Option<f64>> = HashMap::new();
        for component in components {
            let Some(source) = source_of(component) else {
                continue;
            };
            let key = (source.canvas_id, source.component_id);
            if origin_revs.contains_key(&key) {
                continue;
            }
            let rows = self
                .database
                .owned_rows(COMPONENT_REV, &[key.0.as_str(), key.1.as_str()])
                .await?;
            let rev = match rows.first() {
                Some(row) => Some(f64::from(row.try_get::<_, i32>("rev")?)),
                None => None,
            };
            origin_revs.insert(key, rev);
        }
        let list = components
            .iter()
            .map(|component| {
                let origin_rev = source_of(component).and_then(|source| {
                    origin_revs
                        .get(&(source.canvas_id, source.component_id))
                        .copied()
                        .flatten()
                });
                component_detail(canvas, component, origin_rev)
            })
            .collect();
        Ok(JsValue::Array(list))
    }

    async fn libraries(&self, current: &str, user: &str) -> Result<JsValue, Failure> {
        let rows = self
            .database
            .owned_rows(LIBRARIES, &[user, current])
            .await?;
        let mut libraries: Vec<(String, String, Vec<JsValue>)> = Vec::new();
        for row in &rows {
            let canvas_id: String = row.try_get("canvas_id")?;
            let canvas_name: String = row.try_get("canvas_name")?;
            let component = component_from_row(row)?;
            let origin_rev = row.try_get::<_, Option<i32>>("origin_rev")?.map(f64::from);
            let entry = JsValue::Object(library_entry_fields(&component, origin_rev));
            match libraries.last_mut() {
                Some((id, _, entries)) if *id == canvas_id => entries.push(entry),
                _ => libraries.push((canvas_id, canvas_name, vec![entry])),
            }
        }
        let list = libraries
            .into_iter()
            .map(|(id, name, components)| {
                JsValue::object(vec![
                    ("id", JsValue::from(id)),
                    ("name", JsValue::from(name)),
                    ("components", JsValue::Array(components)),
                ])
            })
            .collect();
        Ok(JsValue::Array(list))
    }
}

fn component_from_row(row: &Row) -> Result<JsValue, Failure> {
    let props =
        JsValue::from_jsonb(&row.try_get::<_, String>("props")?).map_err(|_| "invalid props")?;
    let slots =
        JsValue::from_jsonb(&row.try_get::<_, String>("slots")?).map_err(|_| "invalid slots")?;
    let mut fields = vec![
        (
            "id".to_owned(),
            JsValue::from(row.try_get::<_, String>("id")?),
        ),
        (
            "name".to_owned(),
            JsValue::from(row.try_get::<_, String>("component_name")?),
        ),
        (
            "description".to_owned(),
            JsValue::from(row.try_get::<_, String>("description")?),
        ),
        ("props".to_owned(), props),
        ("slots".to_owned(), slots),
        (
            "mainFrameId".to_owned(),
            match row.try_get::<_, Option<String>>("main_frame_id")? {
                Some(id) => JsValue::from(id),
                None => JsValue::Null,
            },
        ),
    ];
    if let Some(code) = row.try_get::<_, Option<String>>("code")? {
        fields.push((
            "code".to_owned(),
            JsValue::from_jsonb(&code).map_err(|_| "invalid code")?,
        ));
    }
    if let Some(source) = row.try_get::<_, Option<String>>("source")? {
        fields.push((
            "source".to_owned(),
            JsValue::from_jsonb(&source).map_err(|_| "invalid source")?,
        ));
    }
    Ok(JsValue::Object(fields))
}

fn components_of(canvas: &JsValue) -> &[JsValue] {
    canvas
        .get("components")
        .and_then(JsValue::as_array)
        .unwrap_or(&[])
}

struct Source {
    canvas_id: String,
    component_id: String,
    rev: Option<f64>,
}

fn source_of(component: &JsValue) -> Option<Source> {
    let source = component.get("source")?;
    Some(Source {
        canvas_id: source.get("canvasId")?.as_str()?.to_owned(),
        component_id: source.get("componentId")?.as_str()?.to_owned(),
        rev: match source.get("rev") {
            Some(JsValue::Number(rev)) => Some(*rev),
            _ => None,
        },
    })
}

fn library_entry_fields(component: &JsValue, origin_rev: Option<f64>) -> Vec<(String, JsValue)> {
    let id = string_field(component, "id");
    let name = string_field(component, "name");
    let mut fields = vec![
        ("id".to_owned(), JsValue::from(id.clone())),
        ("name".to_owned(), JsValue::from(name)),
        (
            "signature".to_owned(),
            JsValue::from(component_signature(component)),
        ),
    ];
    let description = string_field(component, "description");
    if !description.is_empty() {
        fields.push(("description".to_owned(), JsValue::from(description)));
    }
    fields.push(("usage".to_owned(), JsValue::from(usage_example(component))));
    let main_frame_id = component
        .get("mainFrameId")
        .and_then(JsValue::as_str)
        .unwrap_or("");
    if main_frame_id.is_empty() {
        fields.push(("main_missing".to_owned(), JsValue::Bool(true)));
    }
    if let Some(code) = component.get("code").filter(|code| code.truthy()) {
        fields.push(("code".to_owned(), code.clone()));
    }
    if let Some(source) = source_of(component)
        && let (Some(from_rev), Some(to_rev)) = (source.rev, origin_rev)
        && to_rev > from_rev
    {
        fields.push((
            "library_update_available".to_owned(),
            JsValue::object(vec![
                ("from_rev", JsValue::from(from_rev)),
                ("to_rev", JsValue::from(to_rev)),
                ("canvas_id", JsValue::from(source.canvas_id)),
            ]),
        ));
    }
    fields
}

struct Usage {
    instances: usize,
    frames: Vec<JsValue>,
}

fn usage_of(canvas: &JsValue, id: &str) -> Usage {
    let marker = format!(" {INSTANCE_ATTR}=\"{id}\"");
    let mut frames = Vec::new();
    let mut total = 0;
    for frame in canvas
        .get("frames")
        .and_then(JsValue::as_array)
        .unwrap_or(&[])
    {
        let html = frame.get("html").and_then(JsValue::as_str).unwrap_or("");
        let instances = html.matches(&marker).count();
        if instances == 0 {
            continue;
        }
        total += instances;
        let approved = frame
            .get("approval")
            .and_then(|approval| approval.get("status"))
            .and_then(JsValue::as_str)
            == Some("ready_for_dev");
        frames.push(JsValue::object(vec![
            ("id", JsValue::from(string_field(frame, "id"))),
            ("name", JsValue::from(string_field(frame, "name"))),
            ("instances", JsValue::from(instances)),
            ("approved", JsValue::Bool(approved)),
        ]));
    }
    Usage {
        instances: total,
        frames,
    }
}

fn component_detail(canvas: &JsValue, component: &JsValue, origin_rev: Option<f64>) -> JsValue {
    let id = string_field(component, "id");
    let usage = usage_of(canvas, &id);
    let mut fields = library_entry_fields(component, origin_rev);
    fields.push(("instances".to_owned(), JsValue::from(usage.instances)));
    fields.push((
        "rev".to_owned(),
        component.get("rev").cloned().unwrap_or(JsValue::Null),
    ));
    fields.push((
        "props".to_owned(),
        component
            .get("props")
            .cloned()
            .unwrap_or(JsValue::Array(Vec::new())),
    ));
    fields.push((
        "slots".to_owned(),
        component
            .get("slots")
            .cloned()
            .unwrap_or(JsValue::Array(Vec::new())),
    ));
    fields.push((
        "template".to_owned(),
        JsValue::from(string_field(component, "template")),
    ));
    fields.push((
        "css".to_owned(),
        JsValue::from(string_field(component, "rawCss")),
    ));
    let template = string_field(component, "template");
    fields.push(("parts".to_owned(), JsValue::Array(parts_of(&template))));
    let main_frame_id = component
        .get("mainFrameId")
        .cloned()
        .unwrap_or(JsValue::Null);
    let main_image_url = match main_frame_id.as_str().filter(|id| !id.is_empty()) {
        Some(id) => JsValue::from(format!("/i/{id}.png?scale=2")),
        None => JsValue::Null,
    };
    fields.push(("main_frame_id".to_owned(), main_frame_id));
    fields.push(("main_image_url".to_owned(), main_image_url));
    fields.push(("usage_by_frame".to_owned(), JsValue::Array(usage.frames)));
    fields.push(("versions".to_owned(), versions_of(component)));
    fields.push((
        "updated_by".to_owned(),
        JsValue::from(string_field(component, "updatedBy")),
    ));
    let updated_at = match component.get("updatedAt") {
        Some(JsValue::Number(number)) => iso_string(*number),
        _ => "Invalid Date".to_owned(),
    };
    fields.push(("updated_at".to_owned(), JsValue::from(updated_at)));
    JsValue::Object(fields)
}

fn parts_of(template: &str) -> Vec<JsValue> {
    let mut entries: Vec<(String, TemplateElement)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for element in template_elements(template) {
        let Some(key) = element
            .attr(PART_ATTR)
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
        else {
            continue;
        };
        if let Some(index) = at.get(&key).copied() {
            entries[index].1 = element;
        } else {
            at.insert(key.clone(), entries.len());
            entries.push((key, element));
        }
    }
    entries
        .into_iter()
        .map(|(key, element)| {
            let mut fields = vec![
                ("key".to_owned(), JsValue::from(key)),
                ("tag".to_owned(), JsValue::from(element.tag.clone())),
            ];
            if let Some(class) = element.attr("class").filter(|class| !class.is_empty()) {
                fields.push(("class".to_owned(), JsValue::from(class)));
            }
            if let Some(text_prop) = text_prop(&element) {
                fields.push(("text_prop".to_owned(), JsValue::from(text_prop)));
            }
            if let Some(slot) = element.attr(SLOT_ATTR) {
                fields.push(("slot".to_owned(), JsValue::from(slot)));
            }
            if element.tag == "doop-use"
                && let Some(component) = element.attr("component")
            {
                fields.push(("component".to_owned(), JsValue::from(component)));
            }
            JsValue::Object(fields)
        })
        .collect()
}

fn text_prop(element: &TemplateElement) -> Option<String> {
    let raw = element.attr(BIND_ATTR)?;
    let mut found = None;
    for piece in raw.split(',') {
        let text = js_trim(piece);
        if text.is_empty() {
            continue;
        }
        match text.rfind(':') {
            Some(at) => {
                if !is_prop_name(js_trim(&text[at + 1..])) {
                    continue;
                }
            }
            None => {
                if is_prop_name(text) {
                    found = Some(text.to_owned());
                }
            }
        }
    }
    found
}

fn is_prop_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 40
        || !bytes[0].is_ascii_lowercase()
        || !bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    {
        return false;
    }
    !matches!(
        value,
        "component" | "id" | "class" | "style" | "overrides" | "slot"
    ) && !value.starts_with("data-doop-")
}

fn versions_of(component: &JsValue) -> JsValue {
    let history = component
        .get("history")
        .and_then(JsValue::as_array)
        .unwrap_or(&[]);
    JsValue::Array(
        history
            .iter()
            .map(|entry| {
                let mut fields = Vec::new();
                if let Some(rev) = entry.get("rev") {
                    fields.push(("rev".to_owned(), rev.clone()));
                }
                if let Some(saved_at) = entry.get("savedAt") {
                    fields.push(("saved_at".to_owned(), saved_at.clone()));
                }
                if let Some(saved_by) = entry.get("savedBy") {
                    fields.push(("saved_by".to_owned(), saved_by.clone()));
                }
                JsValue::Object(fields)
            })
            .collect(),
    )
}

fn component_signature(component: &JsValue) -> String {
    let props = component
        .get("props")
        .and_then(JsValue::as_array)
        .unwrap_or(&[]);
    let props: Vec<String> = props
        .iter()
        .map(|prop| {
            let name = prop.get("name").and_then(JsValue::as_str).unwrap_or("");
            let kind = prop.get("type").and_then(JsValue::as_str).unwrap_or("");
            let kind = if kind == "enum" {
                prop.get("options")
                    .and_then(JsValue::as_array)
                    .unwrap_or(&[])
                    .iter()
                    .map(js_to_string)
                    .collect::<Vec<_>>()
                    .join("|")
            } else {
                kind.to_owned()
            };
            let mut text = format!("{name}: {kind}");
            if let Some(default) = prop.get("default") {
                text.push_str(" = ");
                text.push_str(&js_to_string(default));
            }
            text
        })
        .collect();
    let slots = component
        .get("slots")
        .and_then(JsValue::as_array)
        .unwrap_or(&[]);
    let slots: Vec<&str> = slots
        .iter()
        .filter_map(|slot| slot.get("name").and_then(JsValue::as_str))
        .collect();
    let slots = if slots.is_empty() {
        String::new()
    } else {
        format!(" slots: {}", slots.join(", "))
    };
    format!(
        "{}({}){}",
        string_field(component, "name"),
        props.join(", "),
        slots
    )
}

fn usage_example(component: &JsValue) -> String {
    let mut props = String::new();
    if let Some(list) = component.get("props").and_then(JsValue::as_array) {
        for prop in list
            .iter()
            .filter(|prop| prop.get("type").and_then(JsValue::as_str) != Some("boolean"))
            .take(4)
        {
            let name = prop.get("name").and_then(JsValue::as_str).unwrap_or("");
            let first = prop
                .get("options")
                .and_then(JsValue::as_array)
                .and_then(|options| options.first());
            let value = first.map_or_else(|| "…".to_owned(), js_to_string);
            props.push_str(&format!(" {name}=\"{value}\""));
        }
    }
    let slots = component
        .get("slots")
        .and_then(JsValue::as_array)
        .unwrap_or(&[])
        .iter()
        .filter_map(|slot| slot.get("name").and_then(JsValue::as_str))
        .map(|name| format!("<template slot=\"{name}\">…</template>"))
        .collect::<String>();
    format!(
        "<doop-use component=\"{}\"{}>{}</doop-use>",
        string_field(component, "name"),
        props,
        slots
    )
}

fn js_to_string(value: &JsValue) -> String {
    match value {
        JsValue::String(text) => text.clone(),
        JsValue::Number(_) | JsValue::Bool(_) | JsValue::Null => value.to_json(),
        JsValue::Array(items) => items
            .iter()
            .map(|item| match item {
                JsValue::Null => String::new(),
                other => js_to_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        JsValue::Object(_) => "[object Object]".to_owned(),
    }
}

fn string_field(component: &JsValue, key: &str) -> String {
    component
        .get(key)
        .and_then(JsValue::as_str)
        .unwrap_or("")
        .to_owned()
}

fn iso_string(millis: f64) -> String {
    let millis = millis.trunc() as i64;
    let days = millis.div_euclid(86_400_000);
    let rem = millis.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        (rem / 60_000) % 60,
        (rem / 1_000) % 60,
        rem % 1_000
    )
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn component_reads_are_ours() {
        for (uri, expected) in [
            (
                "/api/canvases/c-1/components",
                Asked::Components("c-1".to_owned()),
            ),
            (
                "/api/canvases/c-1/components/",
                Asked::Components("c-1".to_owned()),
            ),
            (
                "/API/Canvases/c%2D1/Components?x=1",
                Asked::Components("c-1".to_owned()),
            ),
            (
                "/api/canvases/c-1/component-libraries",
                Asked::Libraries("c-1".to_owned()),
            ),
            (
                "/api/canvases/c-1/component-libraries/",
                Asked::Libraries("c-1".to_owned()),
            ),
        ] {
            assert_eq!(
                asked(&Method::GET, &Uri::from_static(uri)),
                Some(expected),
                "{uri}"
            );
        }
        for (method, uri) in [
            (Method::POST, "/api/canvases/c-1/components"),
            (Method::PATCH, "/api/canvases/c-1/components/x"),
            (Method::GET, "/api/canvases/c-1/components/x/preview"),
            (Method::GET, "/api/canvases/c-1/component-libraries//"),
            (Method::GET, "/api/canvases/c-1/component"),
            (Method::GET, "/api/canvases//components"),
        ] {
            assert_eq!(
                asked(&method, &Uri::from_static(uri)),
                None,
                "{method} {uri}"
            );
        }
    }

    #[test]
    fn a_component_entry_follows_the_node_fields() {
        let component = JsValue::from_jsonb(
            &json!({
                "id": "c1",
                "name": "Button",
                "description": "A button",
                "props": [
                    { "name": "tone", "type": "enum", "options": ["primary", "ghost"], "default": "primary" },
                    { "name": "label", "type": "text" },
                    { "name": "icon", "type": "boolean" }
                ],
                "slots": [{ "name": "icon", "suggested": [] }],
                "template": "<button data-doop-part=\"root\" class=\"btn\" data-doop-prop=\"label\"><span data-doop-part=\"icon\" data-doop-slot=\"icon\" data-doop-use=\"\"><doop-use data-doop-part=\"use\" component=\"Icon\"></doop-use></span></button>",
                "rawCss": ".btn{color:red}",
                "mainFrameId": "f1",
                "rev": 3,
                "history": [{ "rev": 2, "savedAt": 1700000000000i64, "savedBy": "Yoni" }],
                "updatedAt": 1700000001000i64,
                "updatedBy": "Yoni"
            })
            .to_string(),
        )
        .expect("component JSON");
        let fields = library_entry_fields(&component, None);
        let entry = JsValue::Object(fields);
        assert_eq!(
            entry.get("signature").and_then(JsValue::as_str),
            Some("Button(tone: primary|ghost = primary, label: text, icon: boolean) slots: icon")
        );
        assert_eq!(
            entry.get("usage").and_then(JsValue::as_str),
            Some(
                "<doop-use component=\"Button\" tone=\"primary\" label=\"…\"><template slot=\"icon\">…</template></doop-use>"
            )
        );
        assert_eq!(
            entry.get("description").and_then(JsValue::as_str),
            Some("A button")
        );
        let parts = parts_of(&string_field(&component, "template"));
        assert_eq!(parts.len(), 3);
        assert_eq!(
            parts[0].to_json(),
            r#"{"key":"root","tag":"button","class":"btn","text_prop":"label"}"#
        );
        assert_eq!(
            parts[1].to_json(),
            r#"{"key":"icon","tag":"span","slot":"icon"}"#
        );
        assert_eq!(
            parts[2].to_json(),
            r#"{"key":"use","tag":"doop-use","component":"Icon"}"#
        );
    }

    #[test]
    fn duplicate_part_keys_and_table_roots_follow_node() {
        let parts = parts_of(
            r#"<tr data-doop-part="row"><td data-doop-part="cell" class="a" data-doop-prop="label">One</td><td data-doop-part="cell" class="b">Two</td></tr>"#,
        );
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].to_json(), r#"{"key":"row","tag":"tr"}"#);
        assert_eq!(
            parts[1].to_json(),
            r#"{"key":"cell","tag":"td","class":"a","text_prop":"label"}"#
        );
        let td = parts_of(r#"<td data-doop-part="cell">x</td>"#);
        assert_eq!(td.len(), 1);
        assert_eq!(td[0].to_json(), r#"{"key":"cell","tag":"td"}"#);
        let nested = parts_of(
            r#"<dd data-doop-part="outer"><section data-doop-part="section"><dd data-doop-part="inner">x</dd><span data-doop-part="after">y</span></section></dd>"#,
        );
        let keys: Vec<_> = nested
            .iter()
            .map(|part| part.get("key").and_then(JsValue::as_str))
            .collect();
        assert_eq!(
            keys,
            vec![Some("outer"), Some("section"), Some("after"), Some("inner")]
        );
        let shadow =
            parts_of(r#"<svg><feDropShadow data-doop-part="shadow"></feDropShadow></svg>"#);
        assert_eq!(
            shadow[0].to_json(),
            r#"{"key":"shadow","tag":"fedropshadow"}"#
        );
    }

    #[test]
    fn dates_are_written_as_javascript_iso_strings() {
        assert_eq!(iso_string(0.0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(1_700_000_000_123.0), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_string(1_000_000_000_000.0), "2001-09-09T01:46:40.000Z");
    }
}
