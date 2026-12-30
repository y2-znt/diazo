//! `shared/designTokens.ts` on the Rust side (DIA-60-4): the names, values,
//! themes, aliases and the css / tailwind / markdown exports, byte for byte
//! as Node writes them. Pure text work; the routes and SQL live next door.

use crate::{
    canvas_state::{CanvasToken, js_len, js_space, js_trim},
    jsjson::JsValue,
};

pub(crate) const MAX_TOKEN_THEMES: usize = 8;
pub(crate) const MAX_TOKENS: usize = 500;
pub(crate) const MAX_TOKEN_VALUE: usize = 512;
pub(crate) const MAX_TOKEN_DESCRIPTION: usize = 1024;

pub(crate) const TOKEN_TYPES: [&str; 11] = [
    "color",
    "opacity",
    "radius",
    "spacing",
    "container",
    "breakpoint",
    "fontFamily",
    "fontWeight",
    "fontSize",
    "lineHeight",
    "letterSpacing",
];

/// `TOKEN_GROUPS` flattened: the order `sortTokens` ranks types by.
const TYPE_ORDER: [&str; 11] = [
    "color",
    "opacity",
    "radius",
    "spacing",
    "container",
    "breakpoint",
    "fontFamily",
    "fontWeight",
    "fontSize",
    "lineHeight",
    "letterSpacing",
];

/// `TOKEN_GROUPS`: the add menu's three groups, in its order.
pub(crate) const TOKEN_GROUPS: [&[&str]; 4] = [
    &["color", "opacity", "radius"],
    &["spacing", "container", "breakpoint"],
    &["fontFamily", "fontWeight", "fontSize"],
    &["lineHeight", "letterSpacing"],
];

pub(crate) fn type_label(token_type: &str) -> &'static str {
    match token_type {
        "color" => "Colour",
        "opacity" => "Opacity",
        "radius" => "Radius",
        "spacing" => "Spacing",
        "container" => "Container",
        "breakpoint" => "Breakpoint",
        "fontFamily" => "Font family",
        "fontWeight" => "Font weight",
        "fontSize" => "Font size",
        "lineHeight" => "Line height",
        "letterSpacing" => "Letter spacing",
        _ => "",
    }
}

fn namespace(token_type: &str) -> &'static str {
    match token_type {
        "color" => "--color-",
        "opacity" => "--opacity-",
        "radius" => "--radius-",
        "spacing" => "--spacing-",
        "container" => "--container-",
        "breakpoint" => "--breakpoint-",
        "fontFamily" => "--font-",
        "fontWeight" => "--font-weight-",
        "fontSize" => "--text-",
        "lineHeight" => "--leading-",
        "letterSpacing" => "--tracking-",
        _ => "",
    }
}

pub(crate) fn is_token_type(value: Option<&str>) -> bool {
    value.is_some_and(|value| TOKEN_TYPES.contains(&value))
}

pub(crate) fn is_theme_name(value: &str) -> bool {
    if value == "default" {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

pub(crate) fn is_token_name(value: &str) -> bool {
    js_len(value) <= 128 && name_body(value).is_some()
}

/// `^--[a-zA-Z0-9_-]+$`
fn name_body(value: &str) -> Option<&str> {
    let rest = value.strip_prefix("--")?;
    if rest.is_empty() {
        return None;
    }
    rest.bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        .then_some(rest)
}

/// `normalizeTokenName`: trimmed, whitespace runs to hyphens, `--` added.
pub(crate) fn normalize_token_name(value: Option<&serde_json::Value>) -> String {
    let Some(serde_json::Value::String(text)) = value else {
        return String::new();
    };
    let trimmed = js_trim(text);
    let mut collapsed = String::with_capacity(trimmed.len());
    let mut in_space = false;
    for letter in trimmed.chars() {
        if js_space(letter) {
            if !in_space {
                collapsed.push('-');
                in_space = true;
            }
        } else {
            in_space = false;
            collapsed.push(letter);
        }
    }
    if collapsed.is_empty() || collapsed.starts_with("--") {
        collapsed
    } else {
        format!("--{}", collapsed.trim_start_matches('-'))
    }
}

/// `normalizeTokenValue`: one clean CSS value, or `None`.
pub(crate) fn normalize_token_value(value: Option<&serde_json::Value>) -> Option<String> {
    let owned;
    let text: &str = match value? {
        serde_json::Value::Number(number) => {
            let number = number.as_f64().filter(|value| value.is_finite())?;
            owned = JsValue::Number(number).to_json();
            &owned
        }
        serde_json::Value::String(text) => text,
        _ => return None,
    };
    let trimmed = js_trim(text);
    if trimmed.is_empty() || js_len(trimmed) > MAX_TOKEN_VALUE {
        return None;
    }
    if trimmed
        .chars()
        .any(|letter| matches!(letter, ';' | '{' | '}' | '<' | '>' | '\n' | '\r' | '\\'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// `cleanDescription`: `undefined` when not given, `None` for a bad value.
pub(crate) fn clean_description(value: Option<&serde_json::Value>) -> Result<Option<String>, ()> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(text) = value.as_str() else {
        return Err(());
    };
    let mut spaced = String::with_capacity(text.len());
    let mut in_space = false;
    for letter in text.chars() {
        if js_space(letter) {
            if !in_space {
                spaced.push(' ');
                in_space = true;
            }
        } else {
            in_space = false;
            spaced.push(letter);
        }
    }
    let clean = js_trim(&spaced).to_owned();
    if js_len(&clean) > MAX_TOKEN_DESCRIPTION {
        return Err(());
    }
    Ok(Some(clean))
}

/// `aliasOf`: the token another value aliases whole, or `None`.
pub(crate) fn alias_of(value: &str) -> Option<&str> {
    let text = js_trim(value);
    let rest = text.strip_prefix("var(")?;
    let body = js_trim(rest.strip_suffix(')')?);
    name_body(body).map(|_| body)
}

pub(crate) fn skip_js_space(text: &str, from: usize) -> usize {
    let mut at = from;
    while let Some((letter, next)) = next_char(text, at) {
        if !js_space(letter) {
            break;
        }
        at = next;
    }
    at
}

pub(crate) fn next_char(text: &str, at: usize) -> Option<(char, usize)> {
    let letter = text.get(at..)?.chars().next()?;
    Some((letter, at + letter.len_utf8()))
}

/// `theme_pairs`: the token's theme overrides in JavaScript key order.
pub(crate) fn theme_pairs(token: &CanvasToken) -> Vec<(String, String)> {
    let Some(JsValue::Object(fields)) = &token.themes else {
        return Vec::new();
    };
    fields
        .iter()
        .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_owned())))
        .collect()
}

pub(crate) fn effective_value(token: &CanvasToken, theme: Option<&str>) -> String {
    if let Some(theme) = theme
        && let Some(JsValue::Object(fields)) = &token.themes
        && let Some((_, JsValue::String(text))) = fields.iter().find(|(key, _)| key == theme)
    {
        return text.clone();
    }
    token.value.clone()
}

/// The themes a token list defines values for, in the canvas's order first.
pub(crate) fn themes_of(tokens: &[&CanvasToken], order: &[String]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for token in tokens {
        if let Some(JsValue::Object(fields)) = &token.themes {
            for (key, _) in fields {
                if !seen.contains(key) {
                    seen.push(key.clone());
                }
            }
        }
    }
    let mut out: Vec<String> = order
        .iter()
        .filter(|theme| seen.contains(theme))
        .cloned()
        .collect();
    let mut rest: Vec<String> = seen
        .into_iter()
        .filter(|theme| !order.contains(theme))
        .collect();
    rest.sort_by_key(|theme| utf16_key(theme));
    out.extend(rest);
    out
}

fn utf16_key(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// The canvas's themes in order, then any a token names that the list lacks.
fn all_themes(tokens: &[&CanvasToken], order: &[String]) -> Vec<String> {
    let mut out = order.to_vec();
    for theme in themes_of(tokens, order) {
        if !order.contains(&theme) {
            out.push(theme);
        }
    }
    out
}

fn type_rank(token_type: &str) -> usize {
    TYPE_ORDER
        .iter()
        .position(|known| *known == token_type)
        .unwrap_or(0)
}

/// `localeCompare` for token names and font families: by primary letter order,
/// spaces then punctuation and digits before letters, then case. Non-ASCII
/// bytes keep their byte order (never overflowing), after ASCII.
pub(crate) fn collate_names(a: &str, b: &str) -> std::cmp::Ordering {
    fn primary(byte: u8) -> u16 {
        match byte {
            b' ' => 0,
            b'_' => 1,
            b'-' => 2,
            b'0'..=b'9' => 3 + u16::from(byte - b'0'),
            b'a'..=b'z' => 13 + u16::from(byte - b'a'),
            b'A'..=b'Z' => 13 + u16::from(byte - b'A'),
            other => 40 + u16::from(other),
        }
    }
    fn secondary(byte: u8) -> u8 {
        u8::from(byte.is_ascii_uppercase())
    }
    let a = a.as_bytes();
    let b = b.as_bytes();
    for (left, right) in a.iter().zip(b) {
        let order = primary(*left).cmp(&primary(*right));
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    let length = a.len().cmp(&b.len());
    if length != std::cmp::Ordering::Equal {
        return length;
    }
    for (left, right) in a.iter().zip(b) {
        let order = secondary(*left).cmp(&secondary(*right));
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    std::cmp::Ordering::Equal
}

/// Indices of the tokens in `sortTokens` order.
pub(crate) fn sorted_indices(tokens: &[CanvasToken]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..tokens.len()).collect();
    order.sort_by(|left, right| {
        let (a, b) = (&tokens[*left], &tokens[*right]);
        type_rank(&a.token_type)
            .cmp(&type_rank(&b.token_type))
            .then_with(|| {
                let delta = a.order - b.order;
                if delta.is_nan() || delta == 0.0 {
                    std::cmp::Ordering::Equal
                } else if delta < 0.0 {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                }
            })
            .then_with(|| collate_names(&a.name, &b.name))
    });
    order
}

pub(crate) fn sort_tokens(tokens: &[CanvasToken]) -> Vec<CanvasToken> {
    sorted_indices(tokens)
        .into_iter()
        .map(|index| tokens[index].clone())
        .collect()
}

fn declarations(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(name, value)| format!("{name}:{value}"))
        .collect::<Vec<_>>()
        .join(";")
}

const THEME_ATTR: &str = "data-doop-theme";
pub(crate) const TOKEN_BLOCK_ATTR: &str = "data-doop-tokens";

pub(crate) fn tokens_css(tokens: &[CanvasToken], theme_order: &[String]) -> String {
    if tokens.is_empty() {
        return String::new();
    }
    let sorted = sort_tokens(tokens);
    let references: Vec<&CanvasToken> = sorted.iter().collect();
    let mut blocks = vec![format!(
        ":root{{{}}}",
        declarations(
            &sorted
                .iter()
                .map(|token| (token.name.clone(), token.value.clone()))
                .collect::<Vec<_>>()
        )
    )];
    for theme in all_themes(&references, theme_order) {
        let pairs: Vec<(String, String)> = sorted
            .iter()
            .map(|token| (token.name.clone(), effective_value(token, Some(&theme))))
            .collect();
        blocks.push(format!(
            ":root[{THEME_ATTR}=\"{theme}\"],[{THEME_ATTR}=\"{theme}\"]{{{}}}",
            declarations(&pairs)
        ));
    }
    blocks.join("\n")
}

/// A name under its type's Tailwind namespace.
fn tailwind_name(token: &CanvasToken) -> String {
    let prefix = namespace(&token.token_type);
    if token.name.starts_with(prefix) {
        token.name.clone()
    } else {
        let rest = token.name.strip_prefix("--").unwrap_or(&token.name);
        format!("{prefix}{rest}")
    }
}

fn tailwind_names(tokens: &[CanvasToken]) -> std::collections::HashMap<String, String> {
    let raw: std::collections::HashSet<&str> = tokens.iter().map(|t| t.name.as_str()).collect();
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for token in tokens {
        *counts.entry(tailwind_name(token)).or_default() += 1;
    }
    tokens
        .iter()
        .map(|token| {
            let name = tailwind_name(token);
            let collides = counts.get(&name).copied().unwrap_or(0) > 1
                || (name != token.name && raw.contains(name.as_str()));
            let kept = if collides { token.name.clone() } else { name };
            (token.name.clone(), kept)
        })
        .collect()
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
}

/// Rewrites `var(--name ... ,|)` to the token's namespaced name.
fn rewrite_tailwind_value(
    value: &str,
    renamed: &std::collections::HashMap<String, String>,
) -> String {
    let mut out = String::with_capacity(value.len());
    let mut last = 0;
    let bytes = value.as_bytes();
    let mut at = 0;
    while let Some(rel) = find_bytes(value, at, "var(") {
        let start = rel;
        let mut cursor = skip_js_space(value, start + 4);
        let name_start = cursor;
        while cursor < bytes.len() && is_name_byte(bytes[cursor]) {
            cursor += 1;
        }
        if cursor - name_start < 3 || !bytes[name_start..].starts_with(b"--") {
            at = start + 4;
            continue;
        }
        let name = &value[name_start..cursor];
        // ((?:\s|\/\*[\s\S]*?\*\/)*[,)]): whitespace and comments, then , or )
        let mut end = cursor;
        loop {
            if let Some((letter, next)) = next_char(value, end)
                && js_space(letter)
            {
                end = next;
                continue;
            }
            if value[end..].starts_with("/*")
                && let Some(close) = value[end + 2..].find("*/")
            {
                end = end + 2 + close + 2;
                continue;
            }
            break;
        }
        let Some(&terminator) = bytes.get(end) else {
            at = start + 4;
            continue;
        };
        if terminator != b',' && terminator != b')' {
            at = start + 4;
            continue;
        }
        let end = end + 1;
        out.push_str(&value[last..start]);
        if let Some(new_name) = renamed.get(name) {
            out.push_str("var(");
            out.push_str(new_name);
            out.push_str(&value[cursor..end]);
        } else {
            out.push_str(&value[start..end]);
        }
        last = end;
        at = end;
    }
    out.push_str(&value[last..]);
    out
}

fn find_bytes(hay: &str, from: usize, needle: &str) -> Option<usize> {
    if needle.is_empty() || from > hay.len() {
        return None;
    }
    hay.get(from..)?.find(needle).map(|at| at + from)
}

pub(crate) fn tokens_tailwind(tokens: &[CanvasToken], theme_order: &[String]) -> String {
    if tokens.is_empty() {
        return String::new();
    }
    let renamed = tailwind_names(tokens);
    let sorted = sort_tokens(tokens);
    let references: Vec<&CanvasToken> = sorted.iter().collect();
    let lines: Vec<String> = sorted
        .iter()
        .map(|token| {
            format!(
                "  {}: {};",
                renamed.get(&token.name).map_or(&token.name, |name| name),
                rewrite_tailwind_value(&token.value, &renamed)
            )
        })
        .collect();
    let mut blocks = vec![format!("@theme {{\n{}\n}}", lines.join("\n"))];
    for theme in all_themes(&references, theme_order) {
        let lines: Vec<String> = sorted
            .iter()
            .map(|token| {
                let value = effective_value(token, Some(&theme));
                format!(
                    "  {}: {};",
                    renamed.get(&token.name).map_or(&token.name, |name| name),
                    rewrite_tailwind_value(&value, &renamed)
                )
            })
            .collect();
        blocks.push(format!(
            "[{THEME_ATTR}=\"{theme}\"] {{\n{}\n}}",
            lines.join("\n")
        ));
    }
    blocks.join("\n\n")
}

pub(crate) fn tokens_markdown(tokens: &[CanvasToken], theme_order: &[String]) -> String {
    if tokens.is_empty() {
        return String::new();
    }
    let sorted = sort_tokens(tokens);
    let references: Vec<&CanvasToken> = sorted.iter().collect();
    let themes = themes_of(&references, theme_order);
    let head = format!(
        "| Token | Value |{} Use |\n| --- | --- |{} --- |",
        themes
            .iter()
            .map(|theme| format!(" {theme} |"))
            .collect::<Vec<_>>()
            .join(""),
        themes.iter().map(|_| " --- |").collect::<Vec<_>>().join("")
    );
    let mut sections = Vec::new();
    for group in TOKEN_GROUPS {
        for token_type in group.iter() {
            let rows: Vec<&CanvasToken> = sorted
                .iter()
                .filter(|token| token.token_type == *token_type)
                .collect();
            if rows.is_empty() {
                continue;
            }
            let lines: Vec<String> = rows
                .iter()
                .map(|token| {
                    let cells: String = themes
                        .iter()
                        .map(|theme| match token.themes.as_ref() {
                            Some(JsValue::Object(fields)) => fields
                                .iter()
                                .find(|(key, _)| key == theme)
                                .and_then(|(_, value)| value.as_str())
                                .map_or_else(|| " |".to_owned(), |value| format!(" `{value}` |")),
                            _ => " |".to_owned(),
                        })
                        .collect();
                    format!(
                        "| `{}` | `{}` |{} {} |",
                        token.name,
                        token.value,
                        cells,
                        token.description.as_deref().unwrap_or("")
                    )
                })
                .collect();
            sections.push(format!(
                "### {}\n\n{}\n{}",
                type_label(token_type),
                head,
                lines.join("\n")
            ));
        }
    }
    sections.join("\n\n")
}

pub(crate) fn find_ci(hay: &str, from: usize, needle: &str) -> Option<usize> {
    let bytes = hay.as_bytes();
    let wanted = needle.as_bytes();
    if wanted.is_empty() {
        return (from <= bytes.len()).then_some(from);
    }
    if from >= bytes.len() || bytes.len() - from < wanted.len() {
        return None;
    }
    let first = wanted[0];
    let last = bytes.len() - wanted.len();
    let mut at = from;
    while at <= last {
        let rel = bytes[at..=last]
            .iter()
            .position(|byte| byte.eq_ignore_ascii_case(&first))?;
        at += rel;
        if bytes[at + 1..at + wanted.len()]
            .iter()
            .zip(&wanted[1..])
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            return Some(at);
        }
        at += 1;
    }
    None
}

pub(crate) fn is_word(letter: char) -> bool {
    letter.is_ascii_alphanumeric() || letter == '_'
}

/// The first `<style ... data-doop-tokens ...>...</style>` block: (start, end).
pub(crate) fn token_block(html: &str) -> Option<(usize, usize)> {
    let mut at = 0;
    loop {
        let pos = find_ci(html, at, "<style")?;
        let after = pos + 6;
        let boundary = next_char(html, after).is_none_or(|(letter, _)| !is_word(letter));
        if !boundary {
            at = after;
            continue;
        }
        let gt = html[after..].find('>')? + after;
        let tag = &html[after..gt];
        if word_bounded_ci(tag, TOKEN_BLOCK_ATTR).is_some() {
            let close = find_ci(html, gt + 1, "</style>")?;
            return Some((pos, close + "</style>".len()));
        }
        at = gt + 1;
    }
}

pub(crate) fn word_bounded_ci(hay: &str, needle: &str) -> Option<usize> {
    let mut from = 0;
    loop {
        let at = find_ci(hay, from, needle)?;
        let before = hay[..at].chars().next_back();
        let after = hay[at + needle.len()..].chars().next();
        if before.is_none_or(|letter| !is_word(letter))
            && after.is_none_or(|letter| !is_word(letter))
        {
            return Some(at);
        }
        from = at + 1;
    }
}

/// `<head\b[^>]*>` / `<html\b[^>]*>` / `<!doctype[^>]*>`: end of the match.
pub(crate) fn tag_end(html: &str, from: usize, name: &str, boundary: bool) -> Option<usize> {
    let mut at = from;
    loop {
        let pos = find_ci(html, at, name)?;
        let after = pos + name.len();
        if boundary && next_char(html, after).is_some_and(|(letter, _)| is_word(letter)) {
            at = after;
            continue;
        }
        return html[after..].find('>').map(|rel| after + rel + 1);
    }
}

pub(crate) fn with_token_block(
    html: &str,
    tokens: &[CanvasToken],
    theme_order: &[String],
) -> String {
    let existing = token_block(html);
    let used = tokens_used_by(html, tokens);
    if used.is_empty() {
        return match existing {
            Some((start, end)) => format!("{}{}", &html[..start], &html[end..]),
            None => html.to_owned(),
        };
    }
    let tag = format!(
        "<style {TOKEN_BLOCK_ATTR}>{}</style>",
        tokens_css(&used, theme_order)
    );
    if let Some((start, end)) = existing {
        if html[start..end] == tag {
            return html.to_owned();
        }
        return format!("{}{}{}", &html[..start], tag, &html[end..]);
    }
    let at = tag_end(html, 0, "<head", true)
        .or_else(|| tag_end(html, 0, "<html", true))
        .or_else(|| tag_end(html, 0, "<!doctype", false))
        .unwrap_or(0);
    format!("{}{}{}", &html[..at], tag, &html[at..])
}

/// `usesToken`: whether the html names a token, through `var(--name)` or `var(--name,`.
pub(crate) fn uses_token(html: &str, name: &str) -> bool {
    let bytes = html.as_bytes();
    let mut at = 0;
    while let Some(start) = find_bytes(html, at, "var(") {
        let mut cursor = skip_js_space(html, start + 4);
        if html[cursor..].starts_with(name) {
            cursor += name.len();
            cursor = skip_js_space(html, cursor);
            if matches!(bytes.get(cursor), Some(b',' | b')')) {
                return true;
            }
        }
        at = start + 4;
    }
    false
}

/// `referencedTokens`: the custom properties a value reads through `var()`, anywhere.
pub(crate) fn referenced_tokens(value: &str) -> Vec<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(start) = find_bytes(value, at, "var(") {
        let mut cursor = skip_js_space(value, start + 4);
        let name_start = cursor;
        while cursor < bytes.len() && is_name_byte(bytes[cursor]) {
            cursor += 1;
        }
        if cursor - name_start >= 3 && bytes[name_start..].starts_with(b"--") {
            out.push(value[name_start..cursor].to_owned());
            at = cursor;
        } else {
            at = start + 4;
        }
    }
    out
}

/// Every token name a `var()` in the html names, in one scan.
fn referenced_token_names(html: &str) -> std::collections::HashSet<&str> {
    let bytes = html.as_bytes();
    let mut out = std::collections::HashSet::new();
    let mut at = 0;
    while let Some(start) = find_bytes(html, at, "var(") {
        let cursor = skip_js_space(html, start + 4);
        let name_start = cursor;
        let mut end = cursor;
        while end < bytes.len() && is_name_byte(bytes[end]) {
            end += 1;
        }
        let candidate = &html[name_start..end];
        if candidate.len() >= 3 && candidate.starts_with("--") {
            let after = skip_js_space(html, end);
            if matches!(bytes.get(after), Some(b',' | b')')) {
                out.insert(candidate);
            }
        }
        at = start + 4;
    }
    out
}

/// `tokensUsedBy`: tokens named by the design, directly or through an alias.
pub(crate) fn tokens_used_by(html: &str, tokens: &[CanvasToken]) -> Vec<CanvasToken> {
    let design = match token_block(html) {
        Some((start, end)) => format!("{}{}", &html[..start], &html[end..]),
        None => html.to_owned(),
    };
    let referenced = referenced_token_names(&design);
    let mut wanted: Vec<String> = Vec::new();
    let mut queue: Vec<String> = tokens
        .iter()
        .filter(|token| referenced.contains(token.name.as_str()))
        .map(|token| token.name.clone())
        .collect();
    while let Some(name) = queue.pop() {
        if wanted.contains(&name) {
            continue;
        }
        wanted.push(name.clone());
        if let Some(token) = tokens.iter().find(|token| token.name == name) {
            for value in std::iter::once(token.value.clone())
                .chain(theme_pairs(token).into_iter().map(|(_, value)| value))
            {
                queue.extend(referenced_tokens(&value));
            }
        }
    }
    sort_tokens(
        &tokens
            .iter()
            .filter(|token| wanted.contains(&token.name))
            .cloned()
            .collect::<Vec<_>>(),
    )
}

/// `renameTokenRefs`: every `var(--from` reference in the html takes `to`.
pub(crate) fn rename_token_refs(html: &str, from: &str, to: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let bytes = html.as_bytes();
    let mut last = 0;
    let mut at = 0;
    while let Some(start) = find_bytes(html, at, "var(") {
        let name_start = skip_js_space(html, start + 4);
        if html[name_start..].starts_with(from) {
            let name_end = name_start + from.len();
            let cursor = skip_js_space(html, name_end);
            if matches!(bytes.get(cursor), Some(b',' | b')')) {
                out.push_str(&html[last..start]);
                out.push_str("var(");
                out.push_str(to);
                last = name_end;
                at = name_end;
                continue;
            }
        }
        at = start + 4;
    }
    out.push_str(&html[last..]);
    out
}

/// `renameThemeAttrs`: `data-doop-theme="from"`, `'from'` or bare `from`.
pub(crate) fn rename_theme_attrs(html: &str, from: &str, to: &str) -> String {
    let bytes = html.as_bytes();
    // First pass: (attr\s*=\s*)(["'])from\2
    let mut first = String::with_capacity(html.len());
    let mut last = 0;
    let mut at = 0;
    while let Some(pos) = find_bytes(html, at, THEME_ATTR) {
        let prefix_end = attr_prefix_end(html, pos + THEME_ATTR.len());
        let Some(prefix_end) = prefix_end else {
            at = pos + THEME_ATTR.len();
            continue;
        };
        let Some(&quote) = bytes.get(prefix_end) else {
            at = pos + THEME_ATTR.len();
            continue;
        };
        if quote != b'"' && quote != b'\'' {
            at = pos + THEME_ATTR.len();
            continue;
        }
        let value_start = prefix_end + 1;
        if !html[value_start..].starts_with(from) {
            at = pos + THEME_ATTR.len();
            continue;
        }
        let value_end = value_start + from.len();
        if bytes.get(value_end) != Some(&quote) {
            at = pos + THEME_ATTR.len();
            continue;
        }
        first.push_str(&html[last..prefix_end]);
        first.push(quote as char);
        first.push_str(to);
        first.push(quote as char);
        last = value_end + 1;
        at = value_end + 1;
    }
    first.push_str(&html[last..]);

    // Second pass: (attr\s*=\s*)from(?=[\s/>]) → $1"to"
    let mut out = String::with_capacity(first.len());
    let mut last = 0;
    let mut at = 0;
    while let Some(pos) = find_bytes(&first, at, THEME_ATTR) {
        let Some(prefix_end) = attr_prefix_end(&first, pos + THEME_ATTR.len()) else {
            at = pos + THEME_ATTR.len();
            continue;
        };
        if !first[prefix_end..].starts_with(from) {
            at = pos + THEME_ATTR.len();
            continue;
        }
        let after = prefix_end + from.len();
        let ok = first
            .get(after..)
            .and_then(|rest| rest.chars().next())
            .is_some_and(|letter| js_space(letter) || letter == '/' || letter == '>');
        if !ok {
            at = pos + THEME_ATTR.len();
            continue;
        }
        out.push_str(&first[last..prefix_end]);
        out.push('"');
        out.push_str(to);
        out.push('"');
        last = after;
        at = after;
    }
    out.push_str(&first[last..]);
    out
}

/// After the attribute name: `\s*=\s*`, returning the index after the `=`.
fn attr_prefix_end(html: &str, from: usize) -> Option<usize> {
    let after_space = skip_js_space(html, from);
    if html.as_bytes().get(after_space) != Some(&b'=') {
        return None;
    }
    Some(skip_js_space(html, after_space + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(text: &str) -> serde_json::Value {
        serde_json::Value::String(text.to_owned())
    }

    fn number(value: f64) -> serde_json::Value {
        serde_json::json!(value)
    }

    fn token(
        name: &str,
        token_type: &str,
        value: &str,
        order: f64,
        themes: &[(&str, &str)],
    ) -> CanvasToken {
        CanvasToken {
            name: name.to_owned(),
            token_type: token_type.to_owned(),
            value: value.to_owned(),
            themes: (!themes.is_empty()).then(|| {
                JsValue::Object(
                    themes
                        .iter()
                        .map(|(theme, value)| ((*theme).to_owned(), JsValue::from(*value)))
                        .collect(),
                )
            }),
            description: None,
            order,
            updated_at: 1,
            updated_by: "Vera".to_owned(),
        }
    }

    #[test]
    fn names_and_values_follow_the_shared_rules() {
        assert_eq!(
            normalize_token_name(Some(&value("color primary"))),
            "--color-primary"
        );
        assert_eq!(
            normalize_token_name(Some(&value("--color-primary"))),
            "--color-primary"
        );
        assert_eq!(normalize_token_name(Some(&value("  -a- "))), "--a-");
        assert_eq!(normalize_token_name(Some(&number(3.0))), "");
        assert!(is_token_name("--color-primary"));
        assert!(is_token_name("--a"));
        assert!(!is_token_name("--"));
        assert!(!is_token_name("-a"));
        assert!(!is_token_name("--a b"));
        assert!(!is_token_name(&format!("--{}", "a".repeat(127))));
        assert!(is_token_name(&format!("--{}", "a".repeat(126))));
    }

    #[test]
    fn values_are_one_clean_css_value() {
        assert_eq!(
            normalize_token_value(Some(&value(" 12px "))),
            Some("12px".to_owned())
        );
        assert_eq!(
            normalize_token_value(Some(&number(0.5))),
            Some("0.5".to_owned())
        );
        assert_eq!(
            normalize_token_value(Some(&number(1.0))),
            Some("1".to_owned())
        );
        assert_eq!(normalize_token_value(Some(&value("a;b"))), None);
        assert_eq!(normalize_token_value(Some(&value("a{b"))), None);
        assert_eq!(normalize_token_value(Some(&value(""))), None);
        assert_eq!(normalize_token_value(Some(&value("a\\b"))), None);
        assert_eq!(
            normalize_token_value(Some(&serde_json::Value::Bool(true))),
            None
        );
        assert_eq!(normalize_token_value(None), None);
        assert!(normalize_token_value(Some(&value(&"x".repeat(512)))).is_some());
        assert_eq!(normalize_token_value(Some(&value(&"x".repeat(513)))), None);
    }

    #[test]
    fn aliases_resolve_through_trimmed_values() {
        assert_eq!(alias_of(" var( --ink ) "), Some("--ink"));
        assert_eq!(alias_of("var(--ink, red)"), None);
        assert_eq!(alias_of("color-mix(in srgb, var(--ink) 50%, white)"), None);
        assert_eq!(alias_of("var(--a-b_1)"), Some("--a-b_1"));
        assert_eq!(alias_of("var(--)"), None);
        assert_eq!(alias_of("var(x)"), None);
    }

    #[test]
    fn exports_match_the_node_format() {
        let mut a = token(
            "--color-brand",
            "color",
            "var(--color-base)",
            2.0,
            &[("dark", "#fff")],
        );
        a.description = Some("Brand colour".to_owned());
        let b = token("--color-base", "color", "#123456", 1.0, &[]);
        let c = token("--space-1", "spacing", "4px", 1.0, &[]);
        let tokens = vec![a, b, c];
        let themes = vec!["dark".to_owned()];
        assert_eq!(
            tokens_css(&tokens, &themes),
            ":root{--color-base:#123456;--color-brand:var(--color-base);--space-1:4px}\n\
             :root[data-doop-theme=\"dark\"],[data-doop-theme=\"dark\"]{--color-base:#123456;--color-brand:#fff;--space-1:4px}"
        );
        assert_eq!(
            tokens_tailwind(&tokens, &themes),
            "@theme {\n  --color-base: #123456;\n  --color-brand: var(--color-base);\n  --spacing-space-1: 4px;\n}\n\n\
             [data-doop-theme=\"dark\"] {\n  --color-base: #123456;\n  --color-brand: #fff;\n  --spacing-space-1: 4px;\n}"
        );
        assert!(
            tokens_markdown(&tokens, &themes).starts_with(
                "### Colour\n\n| Token | Value | dark | Use |\n| --- | --- | --- | --- |\n| `--color-base` | `#123456` | |  |"
            ),
            "{}",
            tokens_markdown(&tokens, &themes)
        );
        assert_eq!(tokens_css(&[], &[]), "");
        assert_eq!(tokens_tailwind(&[], &[]), "");
        assert_eq!(tokens_markdown(&[], &[]), "");
    }

    #[test]
    fn token_block_is_rewritten_where_node_puts_it() {
        let tokens = vec![
            token("--color-ink", "color", "#111", 1.0, &[("dark", "#eee")]),
            token("--color-surface", "color", "var(--color-ink)", 2.0, &[]),
        ];
        let themes = vec!["dark".to_owned()];
        assert_eq!(
            with_token_block("<p>none</p>", &tokens, &themes),
            "<p>none</p>"
        );
        assert_eq!(
            with_token_block(
                "<html><head><title>x</title></head><body style=\"color: var(--color-ink)\"></body></html>",
                &tokens,
                &themes
            ),
            "<html><head><style data-doop-tokens>:root{--color-ink:#111}\n:root[data-doop-theme=\"dark\"],[data-doop-theme=\"dark\"]{--color-ink:#eee}</style><title>x</title></head><body style=\"color: var(--color-ink)\"></body></html>"
        );
        let old = "<html><head><style data-doop-tokens>:root{--color-ink:#000}</style></head><body style=\"color: var(--color-ink)\"></body></html>";
        let next = with_token_block(old, &tokens, &themes);
        assert!(next.contains("--color-ink:#111"));
        assert_eq!(
            with_token_block("<p style=\"color: var(--gone)\">x</p>", &tokens, &themes),
            "<p style=\"color: var(--gone)\">x</p>"
        );
        let removed = with_token_block(
            "<p><style data-doop-tokens>:root{--gone:1}</style>x</p>",
            &tokens,
            &themes,
        );
        assert_eq!(removed, "<p>x</p>");
        assert!(
            with_token_block(
                "<html><body style=\"color: var(--color-ink)\"></body></html>",
                &tokens,
                &themes
            )
            .starts_with("<html><style data-doop-tokens>")
        );
        assert!(
            with_token_block(
                "<!doctype html><p style=\"color: var(--color-ink)\"></p>",
                &tokens,
                &themes
            )
            .starts_with("<!doctype html><style data-doop-tokens>")
        );
    }

    #[test]
    fn rename_helpers_touch_only_references() {
        assert_eq!(
            rename_token_refs(
                "<p style=\"color: var( --old , red)\">var(--old)</p>",
                "--old",
                "--new"
            ),
            "<p style=\"color: var(--new , red)\">var(--new)</p>"
        );
        assert_eq!(
            rename_token_refs("var(--oldish)", "--old", "--new"),
            "var(--oldish)"
        );
        assert_eq!(
            rename_theme_attrs(
                "<html data-doop-theme=\"dark\"><body data-doop-theme='dark'><i data-doop-theme=dark>x</i></body></html>",
                "dark",
                "night"
            ),
            "<html data-doop-theme=\"night\"><body data-doop-theme='night'><i data-doop-theme=\"night\">x</i></body></html>"
        );
        assert_eq!(
            rename_theme_attrs(
                "<html data-doop-theme = \"dark\"><p data-doop-theme=\"darker\"></p></html>",
                "dark",
                "night"
            ),
            "<html data-doop-theme = \"night\"><p data-doop-theme=\"darker\"></p></html>"
        );
    }

    #[test]
    fn collation_puts_lowercase_before_uppercase_and_ignores_case_for_letters() {
        let mut names = vec!["--b", "--A", "--a", "--B", "--a_b", "--a-b", "--1"];
        names.sort_by(|a, b| collate_names(a, b));
        assert_eq!(
            names,
            vec!["--1", "--a", "--A", "--a_b", "--a-b", "--b", "--B"]
        );
    }

    #[test]
    fn token_reference_scan_handles_tens_of_thousands_of_names() {
        use std::fmt::Write;
        const NAMES: usize = 60_000;
        let mut html = String::with_capacity(NAMES * 30);
        for index in 0..NAMES {
            let _ = write!(html, ".a{index}{{color:var(--ink-{index})}}");
        }
        let tokens = vec![
            token("--ink-4242", "color", "#111111", 1.0, &[]),
            token("--ink-59999", "color", "var(--ink-4242)", 2.0, &[]),
            token("--missing", "color", "#222222", 3.0, &[]),
        ];
        let started = std::time::Instant::now();
        let used = tokens_used_by(&html, &tokens);
        let elapsed = started.elapsed();
        let names: Vec<&str> = used.iter().map(|token| token.name.as_str()).collect();
        assert!(names.contains(&"--ink-4242"));
        assert!(names.contains(&"--ink-59999"));
        assert!(!names.contains(&"--missing"));
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "tokens_used_by took {elapsed:?} for {NAMES} names"
        );
    }

    #[test]
    fn collation_orders_spaces_first_and_handles_non_ascii_bytes() {
        let mut families = vec![
            "OpenDyslexic",
            "Open-Face",
            "Open_Face",
            "Open Sans",
            "Inter",
            "Noto Emoji 😀",
            "源ノ角ゴシック",
        ];
        families.sort_by(|a, b| collate_names(&a.to_ascii_lowercase(), &b.to_ascii_lowercase()));
        assert_eq!(
            families,
            vec![
                "Inter",
                "Noto Emoji 😀",
                "Open Sans",
                "Open_Face",
                "Open-Face",
                "OpenDyslexic",
                "源ノ角ゴシック",
            ]
        );
    }
}
