//! JSON as JavaScript writes it with `JSON.stringify`: numbers in the shortest
//! ECMAScript form, strings escaped the way V8 does, and object keys in the
//! order JavaScript enumerates them: integer indices ascending first, then the
//! other keys in insertion order (for JSONB, the order Postgres gives them).

use std::fmt::Write as _;

use ryu_js::Buffer;

/// A value as `JSON.stringify` would write it.
#[derive(Clone, Debug, PartialEq)]
pub enum JsValue {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<JsValue>),
    Object(Vec<(String, JsValue)>),
}

impl JsValue {
    pub fn object(fields: Vec<(&str, JsValue)>) -> Self {
        Self::Object(
            fields
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect(),
        )
    }

    /// The value a column holds, parsed from its JSONB text as JavaScript
    /// `JSON.parse` does: every number is a double, keys keep their order.
    pub fn from_jsonb(text: &str) -> Result<Self, JsonbError> {
        let value: serde_json::Value = serde_json::from_str(text).map_err(|error| {
            let said = error.to_string().to_ascii_lowercase();
            if said.contains("surrogate") {
                JsonbError::Text
            } else {
                JsonbError::Shape
            }
        })?;
        Ok(Self::from_serde(&value))
    }

    pub fn from_serde(value: &serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => Self::Null,
            serde_json::Value::Bool(value) => Self::Bool(*value),
            serde_json::Value::Number(number) => Self::Number(number.as_f64().unwrap_or(f64::NAN)),
            serde_json::Value::String(text) => Self::String(text.clone()),
            serde_json::Value::Array(items) => {
                Self::Array(items.iter().map(Self::from_serde).collect())
            }
            serde_json::Value::Object(map) => Self::Object(js_key_order(
                map.iter()
                    .map(|(key, value)| (key.clone(), Self::from_serde(value)))
                    .collect(),
            )),
        }
    }

    /// The same value with object keys in the order Postgres gives JSONB:
    /// shorter keys first, then bytewise, and integer indices first as
    /// JavaScript writes them.
    pub fn canonical(&self) -> Self {
        match self {
            Self::Object(fields) => {
                let mut fields: Vec<(String, Self)> = fields
                    .iter()
                    .map(|(key, value)| (key.clone(), value.canonical()))
                    .collect();
                fields.sort_by(|a, b| {
                    a.0.len()
                        .cmp(&b.0.len())
                        .then_with(|| a.0.as_bytes().cmp(b.0.as_bytes()))
                });
                Self::Object(js_key_order(fields))
            }
            Self::Array(items) => Self::Array(items.iter().map(Self::canonical).collect()),
            other => other.clone(),
        }
    }

    /// A close count of what this value holds on the heap, for the owner's
    /// memory budget.
    pub fn weight(&self) -> usize {
        match self {
            Self::Null | Self::Bool(_) => 8,
            Self::Number(_) => 8,
            Self::String(text) => 16 + text.len(),
            Self::Array(items) => 24 + items.iter().map(Self::weight).sum::<usize>(),
            Self::Object(fields) => {
                24 + fields
                    .iter()
                    .map(|(key, value)| 24 + key.len() + value.weight())
                    .sum::<usize>()
            }
        }
    }

    /// Whether JavaScript would read this value as true (`Boolean(value)`).
    pub fn truthy(&self) -> bool {
        match self {
            Self::Null => false,
            Self::Bool(value) => *value,
            Self::Number(number) => *number != 0.0 && !number.is_nan(),
            Self::String(text) => !text.is_empty(),
            Self::Array(_) | Self::Object(_) => true,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(text) => Some(text),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&[Self]> {
        match self {
            Self::Array(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_object(&self) -> Option<&[(String, Self)]> {
        match self {
            Self::Object(fields) => Some(fields),
            _ => None,
        }
    }

    pub fn get(&self, key: &str) -> Option<&Self> {
        self.as_object()?
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }

    /// Whether this value has a truthy `.length`, as Node tests it.
    pub fn has_length(&self) -> bool {
        match self {
            Self::Array(items) => !items.is_empty(),
            Self::String(text) => !text.is_empty(),
            Self::Object(fields) => fields
                .iter()
                .find(|(key, _)| key == "length")
                .is_some_and(|(_, value)| value.truthy()),
            _ => false,
        }
    }

    /// `Object.keys(value).length > 0` for JSON values.
    pub fn has_keys(&self) -> bool {
        match self {
            Self::Object(fields) => !fields.is_empty(),
            Self::Array(items) => !items.is_empty(),
            Self::String(text) => !text.is_empty(),
            _ => false,
        }
    }

    /// The bytes `JSON.stringify` writes for this value.
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }

    fn write_to(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(true) => out.push_str("true"),
            Self::Bool(false) => out.push_str("false"),
            Self::Number(number) => {
                if !number.is_finite() {
                    out.push_str("null");
                } else {
                    let mut buffer = Buffer::new();
                    out.push_str(buffer.format(*number));
                }
            }
            Self::String(text) => write_string(text, out),
            Self::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    item.write_to(out);
                }
                out.push(']');
            }
            Self::Object(fields) => {
                out.push('{');
                for (index, (key, value)) in fields.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    write_string(key, out);
                    out.push(':');
                    value.write_to(out);
                }
                out.push('}');
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonbError {
    Shape,
    Text,
}

/// An array index as JavaScript defines one: `0` to `4294967294`, written in
/// canonical decimal form.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let index: u32 = key.parse().ok()?;
    (index != u32::MAX).then_some(index)
}

/// Object keys in the order `Object.keys` gives them: integer indices
/// ascending, then every other key in the order it came.
pub(crate) fn js_key_order(fields: Vec<(String, JsValue)>) -> Vec<(String, JsValue)> {
    let mut indices = Vec::new();
    let mut others = Vec::new();
    for field in fields {
        match array_index(&field.0) {
            Some(index) => indices.push((index, field)),
            None => others.push(field),
        }
    }
    indices.sort_by_key(|(index, _)| *index);
    indices
        .into_iter()
        .map(|(_, field)| field)
        .chain(others)
        .collect()
}

/// JavaScript's `JSON.stringify` for a string: control characters only with
/// their short escapes, or `\u00xx` in lowercase; every other character as UTF-8.
fn write_string(text: &str, out: &mut String) {
    out.push('"');
    for letter in text.chars() {
        match letter {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            letter if (letter as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", letter as u32);
            }
            letter => out.push(letter),
        }
    }
    out.push('"');
}

impl From<bool> for JsValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<&str> for JsValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

impl From<String> for JsValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<i64> for JsValue {
    fn from(value: i64) -> Self {
        Self::Number(value as f64)
    }
}

impl From<i32> for JsValue {
    fn from(value: i32) -> Self {
        Self::Number(f64::from(value))
    }
}

impl From<usize> for JsValue {
    fn from(value: usize) -> Self {
        Self::Number(value as f64)
    }
}

impl From<f64> for JsValue {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn number(value: f64) -> String {
        JsValue::Number(value).to_json()
    }

    #[test]
    fn numbers_are_written_as_javascript_writes_them() {
        assert_eq!(number(1.0), "1");
        assert_eq!(number(-0.0), "0");
        assert_eq!(number(0.1), "0.1");
        assert_eq!(number(1e21), "1e+21");
        assert_eq!(number(1e20), "100000000000000000000");
        assert_eq!(number(9007199254740992.0), "9007199254740992");
        assert_eq!(number(f64::NAN), "null");
        assert_eq!(number(f64::INFINITY), "null");
        assert_eq!(number(f64::NEG_INFINITY), "null");
    }

    #[test]
    fn strings_are_written_as_javascript_writes_them() {
        let letters = "</script> \"quoted\" \\ \u{08}\u{0c}\n\r\t \u{01}\u{1f}\u{7f}\u{85} é ✓ 👩‍🚀 \u{2028}\u{2029} \u{feff}\u{ffff}";
        let expected = "\"</script> \\\"quoted\\\" \\\\ \\b\\f\\n\\r\\t \\u0001\\u001f\u{7f}\u{85} é ✓ 👩‍🚀 \u{2028}\u{2029} \u{feff}\u{ffff}\"";
        assert_eq!(JsValue::from(letters).to_json(), expected);
    }

    #[test]
    fn jsonb_keeps_order_and_rewrites_numbers() {
        assert_eq!(
            JsValue::from_jsonb(r#"{"b":1.0,"a":-0,"c":1e2,"d":[0.10]}"#)
                .map(|value| value.to_json()),
            Ok(r#"{"b":1,"a":0,"c":100,"d":[0.1]}"#.to_owned())
        );
    }

    #[test]
    fn jsonb_object_keys_follow_javascript_order() {
        assert_eq!(
            JsValue::from_jsonb(r#"{"a":1,"10":2,"9":3,"01":4,"-1":5,"4294967295":6,"0":7,"b":8}"#)
                .map(|value| value.to_json()),
            Ok(r#"{"0":7,"9":3,"10":2,"a":1,"01":4,"-1":5,"4294967295":6,"b":8}"#.to_owned())
        );
    }

    #[test]
    fn numbers_keep_every_digit_when_read_from_json() {
        assert_eq!(
            JsValue::from_jsonb("[-1669.6823831726215,-1225.4965300672295]")
                .map(|value| value.to_json()),
            Ok("[-1669.6823831726215,-1225.4965300672295]".to_owned())
        );
    }

    #[test]
    fn canonical_jsonb_order_matches_postgres() {
        let value = serde_json::json!({
            "b": 1, "a": 2, "aa": 3, "10": 4, "2": 5, "A": 6, "z": 7,
            "lengthlong": 8, "n": 1.0, "p": {"b": 1, "a": 2}
        });
        assert_eq!(
            JsValue::from_serde(&value).canonical().to_json(),
            r#"{"2":5,"10":4,"A":6,"a":2,"b":1,"n":1,"p":{"a":2,"b":1},"z":7,"aa":3,"lengthlong":8}"#
        );
    }

    #[test]
    fn truthiness_follows_javascript() {
        assert!(!JsValue::Null.truthy());
        assert!(!JsValue::Number(0.0).truthy());
        assert!(!JsValue::Number(f64::NAN).truthy());
        assert!(JsValue::Number(1.0).truthy());
        assert!(JsValue::Array(vec![]).truthy());
        assert!(JsValue::Object(vec![]).truthy());
    }
}
