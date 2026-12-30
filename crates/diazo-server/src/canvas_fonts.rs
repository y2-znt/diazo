//! The frame passes every token restyle runs on Node (`withLibraryFaces` in
//! `server/actions.ts`): the managed token block, the faces of the canvas's
//! own font library and the hosted web-font links, from `shared/fonts.ts` and
//! `shared/webFonts.ts` (DIA-60-4).

use crate::{
    canvas_state::{CanvasToken, js_space, js_trim},
    canvas_tokens::{
        find_ci, is_word, next_char, skip_js_space, tag_end, with_token_block, word_bounded_ci,
    },
};

#[derive(Clone, Debug)]
pub(crate) struct CustomFont {
    pub family: String,
    pub weight: String,
    pub style: String,
    pub format: String,
    pub url: String,
    pub created_at: i64,
}

const FONT_BLOCK_ATTR: &str = "data-doop-fonts";
const WEB_FONT_LINK_ATTR: &str = "data-doop-webfonts";
const WEB_FONTS_ORIGIN: &str = "https://fonts.googleapis.com";

struct WebFont {
    family: &'static str,
    axes: &'static str,
}

const VARIABLE: &str = "ital,wght@0,100..900;1,100..900";
const UPRIGHT: &str = "wght@100..900";

const WEB_FONTS: [WebFont; 22] = [
    WebFont {
        family: "Inter",
        axes: "ital,opsz,wght@0,14..32,100..900;1,14..32,100..900",
    },
    WebFont {
        family: "Geist",
        axes: UPRIGHT,
    },
    WebFont {
        family: "Roboto",
        axes: VARIABLE,
    },
    WebFont {
        family: "Open Sans",
        axes: "ital,wght@0,300..800;1,300..800",
    },
    WebFont {
        family: "Lato",
        axes: "ital,wght@0,100;0,300;0,400;0,700;0,900;1,100;1,300;1,400;1,700;1,900",
    },
    WebFont {
        family: "Manrope",
        axes: "wght@200..800",
    },
    WebFont {
        family: "DM Sans",
        axes: "ital,opsz,wght@0,9..40,100..1000;1,9..40,100..1000",
    },
    WebFont {
        family: "Space Grotesk",
        axes: "wght@300..700",
    },
    WebFont {
        family: "Plus Jakarta Sans",
        axes: "ital,wght@0,200..800;1,200..800",
    },
    WebFont {
        family: "Work Sans",
        axes: VARIABLE,
    },
    WebFont {
        family: "Nunito",
        axes: "ital,wght@0,200..1000;1,200..1000",
    },
    WebFont {
        family: "Poppins",
        axes: "ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,100;1,200;1,300;1,400;1,500;1,600;1,700;1,800;1,900",
    },
    WebFont {
        family: "Playfair Display",
        axes: "ital,wght@0,400..900;1,400..900",
    },
    WebFont {
        family: "Lora",
        axes: "ital,wght@0,400..700;1,400..700",
    },
    WebFont {
        family: "Merriweather",
        axes: "ital,opsz,wdth,wght@0,18..144,87..112,300..900;1,18..144,87..112,300..900",
    },
    WebFont {
        family: "Source Serif 4",
        axes: "ital,opsz,wght@0,8..60,200..900;1,8..60,200..900",
    },
    WebFont {
        family: "Fraunces",
        axes: "ital,opsz,wght@0,9..144,100..900;1,9..144,100..900",
    },
    WebFont {
        family: "EB Garamond",
        axes: "ital,wght@0,400..800;1,400..800",
    },
    WebFont {
        family: "JetBrains Mono",
        axes: "ital,wght@0,100..800;1,100..800",
    },
    WebFont {
        family: "IBM Plex Mono",
        axes: "ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;1,100;1,200;1,300;1,400;1,500;1,600;1,700",
    },
    WebFont {
        family: "Geist Mono",
        axes: UPRIGHT,
    },
    WebFont {
        family: "Fira Code",
        axes: "wght@300..700",
    },
];

/// `withLibraryFaces`: tokens first, then the faces, then hosted links.
pub(crate) fn with_library_faces(
    html: &str,
    tokens: &[CanvasToken],
    theme_order: &[String],
    fonts: &[CustomFont],
) -> String {
    let with_tokens = with_token_block(html, tokens, theme_order);
    let with_faces = with_font_faces(&with_tokens, fonts);
    with_web_font_links(&with_faces, fonts)
}

fn css_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for letter in value.chars() {
        match letter {
            '"' | '\\' => {
                out.push('\\');
                out.push(letter);
            }
            '\n' | '\r' | '<' | '>' => {}
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

fn font_face_rule(font: &CustomFont) -> String {
    format!(
        "@font-face{{font-family:{};src:url({}) format(\"{}\");font-weight:{};font-style:{};font-display:swap}}",
        css_string(&font.family),
        css_string(&font.url),
        font.format,
        font.weight,
        font.style
    )
}

pub(crate) fn decode_quotes(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let bytes = html.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'&' {
            let rest = &html[at..];
            let lower5 = rest
                .get(..5)
                .filter(|head| head.len() == 5)
                .map(str::to_ascii_lowercase);
            if lower5.as_deref() == Some("&quot") && rest.as_bytes().get(5) == Some(&b';') {
                out.push('"');
                at += 6;
                continue;
            }
            if lower5.as_deref() == Some("&apos") && rest.as_bytes().get(5) == Some(&b';') {
                out.push('\'');
                at += 6;
                continue;
            }
            if rest.starts_with("&#34;") {
                out.push('"');
                at += 5;
                continue;
            }
            if rest.starts_with("&#39;") {
                out.push('\'');
                at += 5;
                continue;
            }
            if rest
                .get(..6)
                .is_some_and(|head| head.eq_ignore_ascii_case("&#x22;"))
            {
                out.push('"');
                at += 6;
                continue;
            }
            if rest
                .get(..6)
                .is_some_and(|head| head.eq_ignore_ascii_case("&#x27;"))
            {
                out.push('\'');
                at += 6;
                continue;
            }
        }
        let (letter, next) = next_char(html, at).expect("char at");
        out.push(letter);
        at = next;
    }
    out
}

/// The style block: (start, content start, content end, match end).
fn style_block(html: &str, attr: &str) -> Option<(usize, usize, usize, usize)> {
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
        if word_bounded_ci(&html[after..gt], attr).is_some() {
            let close = find_ci(html, gt + 1, "</style>")?;
            return Some((pos, gt + 1, close, close + "</style>".len()));
        }
        at = gt + 1;
    }
}

fn insert_at(html: &str) -> usize {
    tag_end(html, 0, "<head", true)
        .or_else(|| tag_end(html, 0, "<html", true))
        .or_else(|| tag_end(html, 0, "<!doctype", false))
        .unwrap_or(0)
}

/// A family split as `family.trim().split(/\s+/)`.
fn family_words(family: &str) -> Vec<&str> {
    let trimmed = js_trim(family);
    let mut words = Vec::new();
    let mut at = 0;
    while at < trimmed.len() {
        while let Some((letter, next)) = next_char(trimmed, at) {
            if !js_space(letter) {
                break;
            }
            at = next;
        }
        let start = at;
        while let Some((letter, next)) = next_char(trimmed, at) {
            if js_space(letter) {
                break;
            }
            at = next;
        }
        if at > start {
            words.push(&trimmed[start..at]);
        }
    }
    words
}

fn starts_with_ci_ascii(text: &str, at: usize, word: &str) -> bool {
    text.len() >= at + word.len()
        && text.as_bytes()[at..at + word.len()]
            .iter()
            .zip(word.as_bytes())
            .all(|(a, b)| a.eq_ignore_ascii_case(b))
}

/// Matches `word1\s+word2\s+…` at `at`, returning the end.
fn match_family_words(text: &str, at: usize, words: &[&str]) -> Option<usize> {
    let first = *words.first()?;
    if !starts_with_ci_ascii(text, at, first) {
        return None;
    }
    let mut end = at + first.len();
    for word in words.iter().skip(1) {
        let spaced = skip_js_space(text, end);
        if spaced == end || !starts_with_ci_ascii(text, spaced, word) {
            return None;
        }
        end = spaced + word.len();
    }
    Some(end)
}

/// `usesFamily`: which a frame names in CSS, quoted or bare.
pub(crate) fn uses_family(html: &str, family: &str) -> bool {
    let words = family_words(family);
    if words.is_empty() {
        return false;
    }
    let bytes = html.as_bytes();
    let mut at = 0;
    while let Some((letter, next)) = next_char(html, at) {
        // quoted: (["'])\s*name\s*\1
        if letter == '"' || letter == '\'' {
            let after = skip_js_space(html, next);
            if let Some(end) = match_family_words(html, after, &words) {
                let closed = skip_js_space(html, end);
                if bytes.get(closed) == Some(&(letter as u8)) {
                    return true;
                }
            }
        }
        // bare: (?<![\w-])name(?![\w-])\s*(?=[,;}"'!]|$)
        let before_ok = at == 0
            || html[..at]
                .chars()
                .next_back()
                .is_none_or(|before| !is_word(before) && before != '-');
        if before_ok && let Some(end) = match_family_words(html, at, &words) {
            let after_ok = html[end..]
                .chars()
                .next()
                .is_none_or(|after| !is_word(after) && after != '-');
            if after_ok {
                let mut cursor = end;
                loop {
                    if let Some((after, _)) = next_char(html, cursor)
                        && matches!(after, ',' | ';' | '}' | '"' | '\'' | '!')
                    {
                        return true;
                    }
                    let Some((after, after_next)) = next_char(html, cursor) else {
                        return true;
                    };
                    if matches!(after, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                        return true;
                    }
                    if !js_space(after) {
                        break;
                    }
                    cursor = after_next;
                }
            }
        }
        at = next;
    }
    false
}

pub(crate) fn with_font_faces(html: &str, library: &[CustomFont]) -> String {
    if library.is_empty() {
        return html.to_owned();
    }
    let decoded = decode_quotes(html);
    let block = style_block(html, FONT_BLOCK_ATTR);
    let design = match block {
        Some(_) => match style_block(&decoded, FONT_BLOCK_ATTR) {
            Some((start, _, _, end)) => format!("{}{}", &decoded[..start], &decoded[end..]),
            None => decoded.clone(),
        },
        None => decoded.clone(),
    };
    let mut used: Vec<(String, bool)> = Vec::new();
    let missing: Vec<&CustomFont> = library
        .iter()
        .filter(|font| {
            if html.contains(&font.url) {
                return false;
            }
            let key = font.family.to_lowercase();
            match used.iter().find(|(known, _)| *known == key) {
                Some((_, value)) => *value,
                None => {
                    let value = uses_family(&design, &font.family);
                    used.push((key, value));
                    value
                }
            }
        })
        .collect();
    if missing.is_empty() {
        return html.to_owned();
    }
    let rules = missing
        .iter()
        .map(|font| font_face_rule(font))
        .collect::<Vec<_>>()
        .join("\n");
    if let Some((_, _, close, _)) = block {
        let inner_ends_newline = html[..close].ends_with('\n');
        return format!(
            "{}{}{}\n{}",
            &html[..close],
            if inner_ends_newline { "" } else { "\n" },
            rules,
            &html[close..]
        );
    }
    let tag = format!("<style {FONT_BLOCK_ATTR}>\n{rules}\n</style>");
    let at = insert_at(html);
    format!("{}{}{}", &html[..at], tag, &html[at..])
}

fn link_block(html: &str) -> Option<(usize, usize)> {
    let mut at = 0;
    loop {
        let pos = find_ci(html, at, "<link")?;
        let after = pos + 5;
        let boundary = next_char(html, after).is_none_or(|(letter, _)| !is_word(letter));
        if !boundary {
            at = after;
            continue;
        }
        let gt = html[after..].find('>')? + after;
        if word_bounded_ci(&html[after..gt], WEB_FONT_LINK_ATTR).is_some() {
            return Some((pos, gt + 1));
        }
        at = gt + 1;
    }
}

fn web_font_by_family(family: &str) -> Option<&'static WebFont> {
    let key = js_trim(family).to_lowercase();
    WEB_FONTS
        .iter()
        .find(|font| font.family.to_lowercase() == key)
}

fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let high = bytes.get(at + 1)?;
            let low = bytes.get(at + 2)?;
            let value = |byte: u8| match byte {
                b'0'..=b'9' => Some(byte - b'0'),
                b'a'..=b'f' => Some(byte - b'a' + 10),
                b'A'..=b'F' => Some(byte - b'A' + 10),
                _ => None,
            };
            out.push((value(*high)? << 4) | value(*low)?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn linked_families(link: &str) -> (Vec<&'static WebFont>, bool) {
    let mut href = "";
    let mut at = 0;
    while let Some(pos) = find_ci(link, at, "href") {
        let after = skip_js_space(link, pos + 4);
        if link.as_bytes().get(after) == Some(&b'=') {
            let value_start = skip_js_space(link, after + 1);
            if let Some(quote) = link.as_bytes().get(value_start).copied()
                && (quote == b'"' || quote == b'\'')
            {
                let rest = &link[value_start + 1..];
                if let Some(close) = rest.find(quote as char) {
                    href = &rest[..close];
                    break;
                }
            }
        }
        at = pos + 4;
    }
    let mut damaged = false;
    let mut fonts = Vec::new();
    let mut at = 0;
    while let Some(pos) = href[at..].find("family=") {
        let start = at + pos + 7;
        let rest = &href[start..];
        let end = rest.find([':', '&']).unwrap_or(rest.len());
        if end > 0 {
            let raw = &rest[..end];
            let spaced = raw.replace('+', " ");
            match decode_uri_component(&spaced) {
                Some(decoded) => fonts.extend(web_font_by_family(&decoded)),
                None => damaged = true,
            }
        }
        at = start + end;
        if at >= href.len() {
            break;
        }
    }
    (fonts, damaged)
}

fn loads_family(html: &str, family: &str) -> bool {
    let words = family_words(family);
    if words.is_empty() {
        return false;
    }
    // fonts.googleapis.com/...family=word1(+|%20| )word2...
    let mut at = 0;
    while let Some(pos) = find_ci(html, at, "fonts.googleapis.com/") {
        let mut cursor = pos + "fonts.googleapis.com/".len();
        while cursor < html.len() {
            if let Some((letter, _)) = next_char(html, cursor)
                && (letter == '"' || letter == '\'' || js_space(letter) || letter == ')')
            {
                break;
            }
            if starts_with_ci_ascii(html, cursor, "family=") {
                let mut end = cursor + 7;
                let mut ok = true;
                for (index, word) in words.iter().enumerate() {
                    if index > 0 {
                        if html[end..].starts_with('+') {
                            end += 1;
                        } else if starts_with_ci_ascii(html, end, "%20") {
                            end += 3;
                        } else if let Some((space, next)) = next_char(html, end)
                            && space == ' '
                        {
                            end = next;
                        } else {
                            ok = false;
                            break;
                        }
                    }
                    if !starts_with_ci_ascii(html, end, word) {
                        ok = false;
                        break;
                    }
                    end += word.len();
                }
                if ok {
                    let look = html[end..].chars().next();
                    let look_ok = look.is_none_or(|letter| {
                        matches!(letter, ':' | '&' | '"' | '\'' | ')') || js_space(letter)
                    });
                    if look_ok {
                        return true;
                    }
                }
            }
            let (_, next) = next_char(html, cursor).expect("char");
            cursor = next;
        }
        at = pos + 1;
    }
    // @font-face { ... font-family: "name" ; }
    let mut at = 0;
    while let Some(pos) = find_ci(html, at, "@font-face") {
        let after = skip_js_space(html, pos + 10);
        if html.as_bytes().get(after) != Some(&b'{') {
            at = pos + 10;
            continue;
        }
        let Some(close) = html[after..].find('}').map(|rel| after + rel) else {
            at = pos + 10;
            continue;
        };
        let region = &html[after + 1..close];
        let mut inner = 0;
        while let Some(found) = find_ci(region, inner, "font-family") {
            let mut cursor = skip_js_space(region, found + 11);
            if region.as_bytes().get(cursor) == Some(&b':') {
                cursor = skip_js_space(region, cursor + 1);
                if let Some((quote, next)) = next_char(region, cursor)
                    && (quote == '"' || quote == '\'')
                {
                    cursor = skip_js_space(region, next);
                }
                if let Some(end) = match_family_words(region, cursor, &words) {
                    let mut tail = skip_js_space(region, end);
                    if let Some((quote, next)) = next_char(region, tail)
                        && (quote == '"' || quote == '\'')
                    {
                        tail = skip_js_space(region, next);
                    }
                    if region.as_bytes().get(tail) == Some(&b';') || tail == region.len() {
                        if tail == region.len() {
                            // the closing brace stands in for the terminator
                            return true;
                        }
                        return true;
                    }
                }
            }
            inner = found + 11;
        }
        at = pos + 10;
    }
    false
}

fn web_fonts_url(fonts: &[&WebFont]) -> String {
    let params = fonts
        .iter()
        .map(|font| format!("family={}:{}", font.family.replace(' ', "+"), font.axes))
        .collect::<Vec<_>>()
        .join("&");
    format!("{WEB_FONTS_ORIGIN}/css2?{params}&display=swap")
}

pub(crate) fn with_web_font_links(html: &str, library: &[CustomFont]) -> String {
    let existing = link_block(html);
    let design = decode_quotes(&match existing {
        Some((start, end)) => format!("{}{}", &html[..start], &html[end..]),
        None => html.to_owned(),
    });
    let uploaded: Vec<String> = library
        .iter()
        .map(|font| font.family.to_lowercase())
        .collect();
    let (linked, damaged) = match existing {
        Some((start, end)) => linked_families(&html[start..end]),
        None => (Vec::new(), false),
    };
    let wanted: Vec<&WebFont> = WEB_FONTS
        .iter()
        .filter(|font| {
            if uploaded.contains(&font.family.to_lowercase()) {
                return false;
            }
            linked.iter().any(|known| known.family == font.family)
                || (uses_family(&design, font.family) && !loads_family(&design, font.family))
        })
        .collect();
    if wanted.is_empty() {
        return match existing {
            Some((start, end)) => format!("{}{}", &html[..start], &html[end..]),
            None => html.to_owned(),
        };
    }
    if !damaged
        && wanted.len() == linked.len()
        && wanted
            .iter()
            .all(|font| linked.iter().any(|known| known.family == font.family))
    {
        return html.to_owned();
    }
    let href = web_fonts_url(&wanted).replace('&', "&amp;");
    let tag = format!("<link rel=\"stylesheet\" {WEB_FONT_LINK_ATTR} href=\"{href}\">");
    if let Some((start, end)) = existing {
        return format!("{}{}{}", &html[..start], tag, &html[end..]);
    }
    let at = insert_at(html);
    format!("{}{}{}", &html[..at], tag, &html[at..])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn font(family: &str) -> CustomFont {
        CustomFont {
            family: family.to_owned(),
            weight: "400".to_owned(),
            style: "normal".to_owned(),
            format: "woff2".to_owned(),
            url: format!("/a/{}.woff2", family.to_lowercase()),
            created_at: 1,
        }
    }

    #[test]
    fn web_fonts_link_the_roster_families_named_in_css() {
        let plain = "<html><head></head><body style=\"font-family: Inter\"></body></html>";
        assert_eq!(
            with_web_font_links(plain, &[]),
            "<html><head><link rel=\"stylesheet\" data-doop-webfonts href=\"https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&amp;display=swap\"></head><body style=\"font-family: Inter\"></body></html>"
        );
        // Already linked: touched only when the set changes.
        let linked = with_web_font_links(plain, &[]);
        assert_eq!(with_web_font_links(&linked, &[]), linked);
        let both = "<p style=\"font-family: 'Open Sans'\"></p><p style=\"font-family: Inter\"></p>";
        let out = with_web_font_links(both, &[]);
        assert!(out.contains("family=Inter:") && out.contains("family=Open+Sans:"));
        // A family the document loads itself is left alone.
        let self_loaded = "<link href=\"https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap\" rel=\"stylesheet\">";
        assert_eq!(with_web_font_links(self_loaded, &[]), self_loaded);
        // A library family wins its roster entry; nothing else linked → no link.
        assert_eq!(
            with_web_font_links(&linked, &[font("Inter")]),
            "<html><head></head><body style=\"font-family: Inter\"></body></html>"
        );
    }

    #[test]
    fn custom_fonts_add_their_face_once() {
        let html = "<html><head></head><body style=\"font-family: 'Inter'\"></body></html>";
        let once = with_font_faces(html, &[font("Inter")]);
        assert_eq!(
            once,
            "<html><head><style data-doop-fonts>\n@font-face{font-family:\"Inter\";src:url(\"/a/inter.woff2\") format(\"woff2\");font-weight:400;font-style:normal;font-display:swap}\n</style></head><body style=\"font-family: 'Inter'\"></body></html>"
        );
        assert_eq!(with_font_faces(&once, &[font("Inter")]), once);
        assert_eq!(with_font_faces(html, &[font("Roboto")]), html);
        // An existing block gains the new rule before its closing tag.
        let more = with_font_faces(&once, &[font("Inter"), font("Roboto")]);
        assert!(more.contains("data-doop-fonts>\n@font-face{font-family:\"Inter\""));
    }
}
