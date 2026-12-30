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
    if !html.as_bytes().contains(&b'&') {
        return html.to_owned();
    }
    let mut out = String::with_capacity(html.len());
    let mut last = 0;
    let mut search = 0;
    while let Some(rel) = html[search..].find('&') {
        let at = search + rel;
        let rest = &html[at..];
        let lower5 = rest
            .get(..5)
            .filter(|head| head.len() == 5)
            .map(str::to_ascii_lowercase);
        let decoded = if lower5.as_deref() == Some("&quot") && rest.as_bytes().get(5) == Some(&b';')
        {
            Some(('"', 6))
        } else if lower5.as_deref() == Some("&apos") && rest.as_bytes().get(5) == Some(&b';') {
            Some(('\'', 6))
        } else if rest.starts_with("&#34;") {
            Some(('"', 5))
        } else if rest.starts_with("&#39;") {
            Some(('\'', 5))
        } else if rest
            .get(..6)
            .is_some_and(|head| head.eq_ignore_ascii_case("&#x22;"))
        {
            Some(('"', 6))
        } else if rest
            .get(..6)
            .is_some_and(|head| head.eq_ignore_ascii_case("&#x27;"))
        {
            Some(('\'', 6))
        } else {
            None
        };
        if let Some((letter, len)) = decoded {
            out.push_str(&html[last..at]);
            out.push(letter);
            last = at + len;
            search = last;
        } else {
            search = at + 1;
        }
    }
    out.push_str(&html[last..]);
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

/// JavaScript's case folding for `/i` without `/u`: one code unit to its
/// uppercase when that is a single character.
fn fold_char(letter: char) -> char {
    if letter.is_ascii() {
        return letter.to_ascii_lowercase();
    }
    let mut upper = letter.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(folded), None) => folded,
        _ => letter,
    }
}

fn eq_ci_char(left: char, right: char) -> bool {
    left == right || fold_char(left) == fold_char(right)
}

/// `word` at `at`, ignoring case beyond ASCII; returns the end in `text`.
fn match_ci(text: &str, at: usize, word: &str) -> Option<usize> {
    let mut left = text.get(at..)?.chars();
    let mut right = word.chars();
    let mut end = at;
    loop {
        let Some(right) = right.next() else {
            return Some(end);
        };
        let left = left.next()?;
        if !eq_ci_char(left, right) {
            return None;
        }
        end += left.len_utf8();
    }
}

/// Matches `word1\s+word2\s+…` at `at`, returning the end.
fn match_family_words(text: &str, at: usize, words: &[&str]) -> Option<usize> {
    let first = *words.first()?;
    let mut end = match_ci(text, at, first)?;
    for word in words.iter().skip(1) {
        let spaced = skip_js_space(text, end);
        if spaced == end {
            return None;
        }
        end = match_ci(text, spaced, word)?;
    }
    Some(end)
}

fn prev_char(text: &str, at: usize) -> Option<(char, usize)> {
    let letter = text.get(..at)?.chars().next_back()?;
    Some((letter, at - letter.len_utf8()))
}

fn family_at(html: &str, bytes: &[u8], at: usize, words: &[&str]) -> bool {
    // quoted: (["'])\s*name\s*\1
    let mut before = at;
    let mut quote = None;
    while let Some((letter, start)) = prev_char(html, before) {
        if js_space(letter) {
            before = start;
            continue;
        }
        if letter == '"' || letter == '\'' {
            quote = Some(letter);
        }
        break;
    }
    if let Some(quote) = quote
        && let Some(end) = match_family_words(html, at, words)
    {
        let closed = skip_js_space(html, end);
        if bytes.get(closed) == Some(&(quote as u8)) {
            return true;
        }
    }
    // bare: (?<![\w-])name(?![\w-])\s*(?=[,;}"'!]|$)
    let before_ok = match prev_char(html, at) {
        None => true,
        Some((letter, _)) => !is_word(letter) && letter != '-',
    };
    if !before_ok {
        return false;
    }
    let Some(end) = match_family_words(html, at, words) else {
        return false;
    };
    let after_ok = next_char(html, end).is_none_or(|(letter, _)| !is_word(letter) && letter != '-');
    if !after_ok {
        return false;
    }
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
            return false;
        }
        cursor = after_next;
    }
}

fn uses_family_words(html: &str, ascii_lower: &str, words: &[&str]) -> bool {
    let Some(first) = words.first().copied() else {
        return false;
    };
    let bytes = html.as_bytes();
    if first.is_ascii() {
        let lower_first = first.to_ascii_lowercase();
        let mut from = 0;
        while let Some(rel) = ascii_lower
            .get(from..)
            .and_then(|rest| rest.find(&lower_first))
        {
            let at = from + rel;
            if family_at(html, bytes, at, words) {
                return true;
            }
            from = match next_char(ascii_lower, at) {
                Some((_, next)) => next,
                None => break,
            };
        }
        return false;
    }
    let first_char = first.chars().next().expect("char");
    for (at, letter) in html.char_indices() {
        if eq_ci_char(letter, first_char) && family_at(html, bytes, at, words) {
            return true;
        }
    }
    false
}

fn uses_family_with(html: &str, ascii_lower: &str, family: &str) -> bool {
    let words = family_words(family);
    if words.first().is_some_and(|first| first.is_ascii()) {
        uses_family_words(html, ascii_lower, &words)
    } else {
        uses_family_words(html, "", &words)
    }
}

/// `usesFamily`: which a frame names in CSS, quoted or bare.
#[cfg(test)]
pub(crate) fn uses_family(html: &str, family: &str) -> bool {
    let words = family_words(family);
    if words.first().is_some_and(|first| first.is_ascii()) {
        let ascii_lower = html.to_ascii_lowercase();
        uses_family_words(html, &ascii_lower, &words)
    } else {
        uses_family_words(html, "", &words)
    }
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
    let ascii_lower = design.to_ascii_lowercase();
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
                    let value = uses_family_with(&design, &ascii_lower, &font.family);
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
                    if let Some(next_end) = match_ci(html, end, word) {
                        end = next_end;
                    } else {
                        ok = false;
                        break;
                    }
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
    let ascii_lower = design.to_ascii_lowercase();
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
                || (uses_family_with(&design, &ascii_lower, font.family)
                    && !loads_family(&design, font.family))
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
    fn family_names_match_beyond_ascii_case() {
        assert!(uses_family(
            "<p style=\"font-family: 'école'\">x</p>",
            "École"
        ));
        assert!(uses_family(
            "<p style='font-family: \"ÉCOLE\"'>x</p>",
            "école"
        ));
        assert!(uses_family(
            "<style>p{font-family: école, sans-serif}</style>",
            "École"
        ));
        assert!(!uses_family(
            "<p style=\"font-family: 'Écolier'\">x</p>",
            "École"
        ));
        assert!(uses_family(
            "<p style=\"font-family: 'École primaire'\">x</p>",
            "école PRIMAIRE"
        ));
        let faces = with_font_faces("<p style=\"font-family: 'école'\">x</p>", &[font("École")]);
        assert!(faces.contains("@font-face{font-family:\"École\""));
    }

    #[test]
    fn non_latin_families_render_without_panicking() {
        let mut library = vec![font("源ノ角ゴシック"), font("Noto Emoji 😀"), font("Inter")];
        library.sort_by(|a, b| {
            crate::canvas_tokens::collate_names(
                &a.family.to_ascii_lowercase(),
                &b.family.to_ascii_lowercase(),
            )
        });
        assert_eq!(
            library
                .iter()
                .map(|font| font.family.as_str())
                .collect::<Vec<_>>(),
            vec!["Inter", "Noto Emoji 😀", "源ノ角ゴシック"]
        );
        let html =
            "<html><head></head><body style=\"font-family: '源ノ角ゴシック'\">x</body></html>";
        let out = with_font_faces(html, &library);
        assert!(out.contains("@font-face{font-family:\"源ノ角ゴシック\""));
        assert!(!out.contains("@font-face{font-family:\"Inter\""));
        let linked = with_library_faces(
            html,
            &[],
            &[],
            &[font("源ノ角ゴシック"), font("Noto Emoji 😀")],
        );
        assert_eq!(linked, out);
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
