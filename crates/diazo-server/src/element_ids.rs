//! `server/elementIds.ts` on the Rust side (DIA-60-5): resolving the element a
//! frame-runtime selector names in a frame's HTML and stamping `data-doop-id`
//! into its start tag by source offset, so the rest of the document comes
//! through byte for byte. A small HTML5 tree builder covers what parse5 gives
//! the stamp: implied html/head/body, auto-closed elements, tables and foreign
//! SVG/MathML content, start-tag and attribute source ranges, and the `like`
//! snippet comparison.

use crate::canvas_state::{js_space, js_trim};

pub(crate) const ELEMENT_ID_ATTR: &str = "data-doop-id";
const ID_ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH: usize = 6;

/// `[a-z0-9]{6}`: the short element id a frame carries.
pub(crate) fn is_element_id(value: &str) -> bool {
    value.len() == ID_LENGTH
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

pub(crate) fn new_element_id() -> Option<String> {
    let mut bytes = [0_u8; ID_LENGTH];
    getrandom::fill(&mut bytes).ok()?;
    Some(
        bytes
            .iter()
            .map(|byte| char::from(ID_ALPHABET[usize::from(*byte) % ID_ALPHABET.len()]))
            .collect(),
    )
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Namespace {
    Html,
    Svg,
    Math,
}

type NodeId = usize;

#[derive(Clone, Debug)]
struct Attr {
    name: String,
    value: String,
    start: usize,
    end: usize,
}

#[derive(Clone, Debug)]
struct Element {
    tag: String,
    attrs: Vec<Attr>,
    namespace: Namespace,
    /// Source range of the explicit start tag (`<tag ...>`), none for implied
    /// elements such as html, head, body and `<tbody>` inserted before a row.
    start_tag: Option<(usize, usize)>,
    children: Vec<NodeId>,
    /// `<template>` content lives apart from `childNodes`, as in parse5.
    template_children: Vec<NodeId>,
    parent: Option<NodeId>,
}

#[derive(Clone, Debug)]
enum Node {
    Element(Element),
    Text(String),
}

struct Document {
    nodes: Vec<Node>,
    roots: Vec<NodeId>,
    html: NodeId,
    head: NodeId,
    body: NodeId,
}

impl Document {
    fn element(&self, id: NodeId) -> &Element {
        match &self.nodes[id] {
            Node::Element(element) => element,
            Node::Text(_) => unreachable!("element id names an element"),
        }
    }

    fn element_mut(&mut self, id: NodeId) -> &mut Element {
        match &mut self.nodes[id] {
            Node::Element(element) => element,
            Node::Text(_) => unreachable!("element id names an element"),
        }
    }

    fn tag(&self, id: NodeId) -> &str {
        &self.element(id).tag
    }

    fn attr(&self, id: NodeId, name: &str) -> Option<&str> {
        self.element(id)
            .attrs
            .iter()
            .find(|attr| attr.name == name)
            .map(|attr| attr.value.as_str())
    }

    fn children_of(&self, id: NodeId) -> &[NodeId] {
        &self.element(id).children
    }

    fn element_children(&self, id: NodeId) -> Vec<NodeId> {
        self.children_of(id)
            .iter()
            .copied()
            .filter(|child| matches!(&self.nodes[*child], Node::Element(_)))
            .collect()
    }

    /// Every element below `from` in document order, without recursion.
    fn walk(&self, from: Option<NodeId>) -> Vec<NodeId> {
        let mut out = Vec::new();
        let mut stack: Vec<NodeId> = match from {
            Some(id) => self.element_children(id).into_iter().rev().collect(),
            None => self
                .roots
                .iter()
                .copied()
                .filter(|child| matches!(&self.nodes[*child], Node::Element(_)))
                .rev()
                .collect(),
        };
        while let Some(next) = stack.pop() {
            out.push(next);
            for child in self.element_children(next).into_iter().rev() {
                stack.push(child);
            }
        }
        out
    }

    fn find_by_id(&self, id: &str) -> Option<NodeId> {
        self.walk(None)
            .into_iter()
            .find(|node| self.attr(*node, "id") == Some(id))
    }

    fn find_by_element_id(&self, id: &str) -> Option<NodeId> {
        self.walk(None)
            .into_iter()
            .find(|node| self.attr(*node, ELEMENT_ID_ATTR) == Some(id))
    }

    fn nth_of_type(&self, parent: NodeId, tag: &str, nth: usize) -> Option<NodeId> {
        if nth == 0 {
            return None;
        }
        self.children_of(parent)
            .iter()
            .copied()
            .filter(|child| match &self.nodes[*child] {
                Node::Element(element) => element.tag.to_ascii_lowercase() == tag,
                Node::Text(_) => false,
            })
            .nth(nth - 1)
    }

    fn text_of(&self, id: NodeId) -> String {
        let mut text = String::new();
        let mut stack = vec![id];
        while let Some(next) = stack.pop() {
            match &self.nodes[next] {
                Node::Text(value) => text.push_str(value),
                Node::Element(element) => {
                    for child in element.children.iter().rev() {
                        stack.push(*child);
                    }
                }
            }
        }
        let mut out = String::with_capacity(text.len());
        let mut in_space = false;
        for letter in text.chars() {
            if js_space(letter) {
                if !in_space {
                    out.push(' ');
                    in_space = true;
                }
            } else {
                in_space = false;
                out.push(letter);
            }
        }
        js_trim(&out).to_owned()
    }
}

fn new_node(
    doc: &mut Document,
    tag: &str,
    namespace: Namespace,
    start_tag: Option<(usize, usize)>,
) -> NodeId {
    let id = doc.nodes.len();
    doc.nodes.push(Node::Element(Element {
        tag: tag.to_owned(),
        attrs: Vec::new(),
        namespace,
        start_tag,
        children: Vec::new(),
        template_children: Vec::new(),
        parent: None,
    }));
    id
}

fn append(doc: &mut Document, parent: NodeId, child: NodeId) {
    doc.nodes[child].element_mut_parent(parent);
    let is_template = doc.tag(parent) == "template";
    let element = doc.element_mut(parent);
    if is_template {
        element.template_children.push(child);
    } else {
        element.children.push(child);
    }
}

impl Node {
    fn element_mut_parent(&mut self, parent: NodeId) {
        if let Node::Element(element) = self {
            element.parent = Some(parent);
        }
    }
}

fn append_text(doc: &mut Document, parent: NodeId, value: String) {
    if value.is_empty() {
        return;
    }
    let id = doc.nodes.len();
    doc.nodes.push(Node::Text(value));
    append(doc, parent, id);
}

/* ------------------------------------------------------------------ */
/* Tokenizer                                                          */
/* ------------------------------------------------------------------ */

struct RawAttr {
    name: String,
    value: String,
    start: usize,
    end: usize,
}

enum Token {
    Start {
        name: String,
        attrs: Vec<RawAttr>,
        self_closing: bool,
        start: usize,
        end: usize,
    },
    End {
        name: String,
    },
    Text(String),
}

fn is_html_space(byte: u8) -> bool {
    matches!(byte, b'\t' | b'\n' | b'\x0c' | b'\r' | b' ')
}

struct Tokenizer<'a> {
    html: &'a str,
    bytes: &'a [u8],
    at: usize,
    raw: Option<(String, bool)>,
    pending_end: Option<String>,
}

impl<'a> Tokenizer<'a> {
    fn new(html: &'a str) -> Self {
        Self {
            html,
            bytes: html.as_bytes(),
            at: 0,
            raw: None,
            pending_end: None,
        }
    }

    fn tokens(mut self) -> Vec<Token> {
        let mut out = Vec::new();
        while let Some(token) = self.next() {
            if let Token::Start { name, .. } = &token {
                self.enter_raw(name);
            }
            out.push(token);
        }
        out
    }

    fn enter_raw(&mut self, tag: &str) {
        match tag {
            "script" | "style" | "xmp" | "iframe" | "noembed" | "noframes" | "noscript" => {
                self.raw = Some((tag.to_owned(), false));
            }
            "title" | "textarea" => {
                self.raw = Some((tag.to_owned(), true));
            }
            "plaintext" => {
                self.raw = Some((tag.to_owned(), false));
            }
            _ => {}
        }
    }

    fn starts_with_ci(&self, at: usize, word: &str) -> bool {
        let end = at + word.len();
        end <= self.bytes.len()
            && self.bytes[at..end]
                .iter()
                .zip(word.as_bytes())
                .all(|(left, right)| left.eq_ignore_ascii_case(right))
    }

    fn next(&mut self) -> Option<Token> {
        loop {
            if let Some(name) = self.pending_end.take() {
                return Some(Token::End { name });
            }
            if self.at >= self.bytes.len() {
                return None;
            }
            if let Some((tag, decode)) = self.raw.clone() {
                return Some(self.next_raw(&tag, decode));
            }
            if self.bytes[self.at] != b'<' {
                let start = self.at;
                while self.at < self.bytes.len() && self.bytes[self.at] != b'<' {
                    self.at += 1;
                }
                let raw = &self.html[start..self.at];
                return Some(Token::Text(decode_entities(raw, false)));
            }
            let start = self.at;
            if self.html[start..].starts_with("<!--") {
                self.at += 4;
                if self.html[self.at..].starts_with('>') {
                    self.at += 1;
                } else if self.html[self.at..].starts_with("->") {
                    self.at += 2;
                } else if let Some(end) = self.html[self.at..].find("-->") {
                    self.at += end + 3;
                } else {
                    self.at = self.bytes.len();
                }
                continue;
            }
            if self.html[start..].starts_with("</") {
                let mut at = start + 2;
                let name_start = at;
                while at < self.bytes.len()
                    && !is_html_space(self.bytes[at])
                    && !matches!(self.bytes[at], b'>' | b'/')
                {
                    at += 1;
                }
                if at == name_start {
                    self.at = (start + 2).min(self.bytes.len());
                    continue;
                }
                let name = self.html[name_start..at].to_ascii_lowercase();
                while at < self.bytes.len() && self.bytes[at] != b'>' {
                    at += 1;
                }
                self.at = (at + 1).min(self.bytes.len());
                return Some(Token::End { name });
            }
            if self.html[start..].starts_with("<!") || self.html[start..].starts_with("<?") {
                let mut at = start + 2;
                while at < self.bytes.len() && self.bytes[at] != b'>' {
                    at += 1;
                }
                self.at = (at + 1).min(self.bytes.len());
                continue;
            }
            // A start tag needs an ASCII letter after `<`; anything else is text.
            if start + 1 >= self.bytes.len() || !self.bytes[start + 1].is_ascii_alphabetic() {
                self.at = start + 1;
                return Some(Token::Text("<".to_owned()));
            }
            let mut at = start + 1;
            let name_start = at;
            while at < self.bytes.len()
                && !is_html_space(self.bytes[at])
                && !matches!(self.bytes[at], b'>' | b'/')
            {
                at += 1;
            }
            let name = self.html[name_start..at].to_ascii_lowercase();
            let mut attrs: Vec<RawAttr> = Vec::new();
            let mut self_closing = false;
            loop {
                while at < self.bytes.len() && is_html_space(self.bytes[at]) {
                    at += 1;
                }
                if at >= self.bytes.len() {
                    break;
                }
                if self.bytes[at] == b'>' {
                    at += 1;
                    break;
                }
                if self.bytes[at] == b'/' {
                    if at + 1 < self.bytes.len() && self.bytes[at + 1] == b'>' {
                        self_closing = true;
                        at += 2;
                        break;
                    }
                    at += 1;
                    continue;
                }
                let attr_start = at;
                while at < self.bytes.len()
                    && !is_html_space(self.bytes[at])
                    && !matches!(self.bytes[at], b'=' | b'>' | b'/')
                {
                    at += 1;
                }
                let attr_name = self.html[attr_start..at].to_ascii_lowercase();
                let name_end = at;
                while at < self.bytes.len() && is_html_space(self.bytes[at]) {
                    at += 1;
                }
                let mut value = String::new();
                let mut attr_end = name_end;
                if at < self.bytes.len() && self.bytes[at] == b'=' {
                    at += 1;
                    while at < self.bytes.len() && is_html_space(self.bytes[at]) {
                        at += 1;
                    }
                    if at < self.bytes.len() && matches!(self.bytes[at], b'"' | b'\'') {
                        let quote = self.bytes[at];
                        at += 1;
                        let value_start = at;
                        while at < self.bytes.len() && self.bytes[at] != quote {
                            at += 1;
                        }
                        value = decode_entities(&self.html[value_start..at], true);
                        if at < self.bytes.len() {
                            at += 1;
                        }
                        attr_end = at;
                    } else {
                        let value_start = at;
                        while at < self.bytes.len()
                            && !is_html_space(self.bytes[at])
                            && self.bytes[at] != b'>'
                        {
                            at += 1;
                        }
                        value = decode_entities(&self.html[value_start..at], true);
                        attr_end = at;
                    }
                }
                // parse5 keeps the first of duplicate attributes and drops the rest.
                if !attr_name.is_empty() && !attrs.iter().any(|attr| attr.name == attr_name) {
                    attrs.push(RawAttr {
                        name: attr_name,
                        value,
                        start: attr_start,
                        end: attr_end,
                    });
                }
            }
            self.at = at;
            return Some(Token::Start {
                name,
                attrs,
                self_closing,
                start,
                end: at.min(self.bytes.len()),
            });
        }
    }

    fn next_raw(&mut self, tag: &str, decode: bool) -> Token {
        let start = self.at;
        if tag == "plaintext" {
            self.at = self.bytes.len();
            self.raw = None;
            let raw = &self.html[start..];
            return Token::Text(if decode {
                decode_entities(raw, false)
            } else {
                raw.to_owned()
            });
        }
        let mut at = self.at;
        let end = loop {
            let Some(found) = self.html[at..].find("</") else {
                break None;
            };
            let candidate = at + found;
            let name_at = candidate + 2;
            if self.starts_with_ci(name_at, tag) {
                let after = name_at + tag.len();
                if after >= self.bytes.len()
                    || is_html_space(self.bytes[after])
                    || matches!(self.bytes[after], b'>' | b'/')
                {
                    break Some(candidate);
                }
            }
            at = candidate + 2;
        };
        let Some(end) = end else {
            self.at = self.bytes.len();
            self.raw = None;
            let raw = &self.html[start..];
            return Token::Text(if decode {
                decode_entities(raw, false)
            } else {
                raw.to_owned()
            });
        };
        let raw = &self.html[start..end];
        let mut close = end + 2 + tag.len();
        while close < self.bytes.len() && self.bytes[close] != b'>' {
            close += 1;
        }
        self.at = (close + 1).min(self.bytes.len());
        self.raw = None;
        if raw.is_empty() {
            Token::End {
                name: tag.to_owned(),
            }
        } else {
            self.pending_end = Some(tag.to_owned());
            Token::Text(if decode {
                decode_entities(raw, false)
            } else {
                raw.to_owned()
            })
        }
    }
}

/* ------------------------------------------------------------------ */
/* Character references                                               */
/* ------------------------------------------------------------------ */

// HTML named character references, including the legacy forms without a semicolon.
// Generate with json.dumps(html.entities.html5, sort_keys=True, indent=2) in Python.
static ENTITIES: std::sync::LazyLock<std::collections::HashMap<&'static str, String>> =
    std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("html_entities.json")).expect("HTML entities")
    });

fn numeric_reference(n: u32) -> char {
    // HTML remaps numeric C1 references using Windows-1252.
    const C1: [char; 32] = [
        '\u{20ac}', '\u{81}', '\u{201a}', '\u{192}', '\u{201e}', '\u{2026}', '\u{2020}',
        '\u{2021}', '\u{2c6}', '\u{2030}', '\u{160}', '\u{2039}', '\u{152}', '\u{8d}', '\u{17d}',
        '\u{8f}', '\u{90}', '\u{2018}', '\u{2019}', '\u{201c}', '\u{201d}', '\u{2022}', '\u{2013}',
        '\u{2014}', '\u{2dc}', '\u{2122}', '\u{161}', '\u{203a}', '\u{153}', '\u{9d}', '\u{17e}',
        '\u{178}',
    ];
    match n {
        0 => char::REPLACEMENT_CHARACTER,
        0x80..=0x9f => C1[(n - 0x80) as usize],
        _ => char::from_u32(n).unwrap_or(char::REPLACEMENT_CHARACTER),
    }
}

fn decode_entities(text: &str, attribute: bool) -> String {
    if text.contains('\r') {
        return decode_entities(&text.replace("\r\n", "\n").replace('\r', "\n"), attribute);
    }
    if !text.contains('&') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'&' {
            let mut cursor = at + 1;
            if cursor < bytes.len() && bytes[cursor] == b'#' {
                cursor += 1;
                let hex = cursor < bytes.len() && matches!(bytes[cursor], b'x' | b'X');
                if hex {
                    cursor += 1;
                }
                let digits_start = cursor;
                while cursor < bytes.len()
                    && (if hex {
                        bytes[cursor].is_ascii_hexdigit()
                    } else {
                        bytes[cursor].is_ascii_digit()
                    })
                {
                    cursor += 1;
                }
                if cursor > digits_start {
                    let digits = &text[digits_start..cursor];
                    let code = u32::from_str_radix(digits, if hex { 16 } else { 10 }).ok();
                    if cursor < bytes.len() && bytes[cursor] == b';' {
                        cursor += 1;
                    }
                    out.push(numeric_reference(code.unwrap_or(0)));
                    at = cursor;
                    continue;
                }
            } else {
                // The longest HTML name has 32 bytes including its semicolon.
                while cursor < bytes.len()
                    && cursor - at <= 32
                    && bytes[cursor].is_ascii_alphanumeric()
                {
                    cursor += 1;
                }
                if bytes.get(cursor) == Some(&b';') {
                    cursor += 1;
                }
                let matched = (at + 2..=cursor)
                    .rev()
                    .find_map(|end| ENTITIES.get(&text[at + 1..end]).map(|value| (end, value)));
                if let Some((end, value)) = matched {
                    let ambiguous = attribute
                        && bytes[end - 1] != b';'
                        && bytes
                            .get(end)
                            .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'=');
                    if !ambiguous {
                        out.push_str(value);
                        at = end;
                        continue;
                    }
                }
            }
        }
        let letter = text[at..].chars().next().unwrap_or('&');
        out.push(letter);
        at += letter.len_utf8();
    }
    out
}

/* ------------------------------------------------------------------ */
/* Tree builder                                                       */
/* ------------------------------------------------------------------ */

const VOID: [&str; 15] = [
    "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "img", "input",
    "keygen", "link", "meta", "param",
];
const VOID_REST: [&str; 3] = ["source", "track", "wbr"];

fn is_void(tag: &str) -> bool {
    VOID.contains(&tag) || VOID_REST.contains(&tag)
}

const P_CLOSERS: [&str; 29] = [
    "address",
    "article",
    "aside",
    "blockquote",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dd",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hgroup",
    "hr",
    "li",
    "listing",
    "main",
    "menu",
];
const P_CLOSERS_REST: [&str; 9] = [
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "table",
    "ul",
    "xmp",
    "plaintext",
];

fn closes_p(tag: &str) -> bool {
    P_CLOSERS.contains(&tag) || P_CLOSERS_REST.contains(&tag)
}

fn is_heading(tag: &str) -> bool {
    matches!(tag, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

const HEAD_TAGS: [&str; 9] = [
    "base", "basefont", "bgsound", "link", "meta", "title", "noscript", "noframes", "style",
];

fn is_head_tag(tag: &str) -> bool {
    HEAD_TAGS.contains(&tag) || tag == "script"
}

const TABLE_SECTIONS: [&str; 3] = ["tbody", "thead", "tfoot"];

fn is_table_part(tag: &str) -> bool {
    matches!(
        tag,
        "table" | "tbody" | "thead" | "tfoot" | "tr" | "td" | "th" | "caption" | "colgroup" | "col"
    )
}

fn is_special_element(tag: &str) -> bool {
    matches!(
        tag,
        "address"
            | "applet"
            | "area"
            | "article"
            | "aside"
            | "base"
            | "basefont"
            | "bgsound"
            | "blockquote"
            | "body"
            | "br"
            | "button"
            | "caption"
            | "center"
            | "col"
            | "colgroup"
            | "dd"
            | "details"
            | "dir"
            | "div"
            | "dl"
            | "dt"
            | "embed"
            | "fieldset"
            | "figcaption"
            | "figure"
            | "footer"
            | "form"
            | "frame"
            | "frameset"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "head"
            | "header"
            | "hgroup"
            | "hr"
            | "html"
            | "iframe"
            | "img"
            | "input"
            | "keygen"
            | "li"
            | "link"
            | "listing"
            | "main"
            | "marquee"
            | "menu"
            | "meta"
            | "nav"
            | "noembed"
            | "noframes"
            | "noscript"
            | "object"
            | "ol"
            | "p"
            | "param"
            | "plaintext"
            | "pre"
            | "script"
            | "search"
            | "section"
            | "select"
            | "source"
            | "style"
            | "summary"
            | "table"
            | "tbody"
            | "td"
            | "template"
            | "textarea"
            | "tfoot"
            | "th"
            | "thead"
            | "title"
            | "tr"
            | "track"
            | "ul"
            | "wbr"
            | "xmp"
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    BeforeHtml,
    BeforeHead,
    InHead,
    AfterHead,
    InBody,
}

struct Tree<'a> {
    doc: Document,
    stack: Vec<NodeId>,
    phase: Phase,
    html: &'a str,
    fragment: Option<NodeId>,
}

fn parse(html: &str) -> Document {
    let mut tree = Tree::new(html, None);
    for token in Tokenizer::new(html).tokens() {
        tree.process(token);
    }
    tree.finish();
    tree.doc
}

fn namespace_of(doc: &Document, parent: Option<NodeId>, tag: &str) -> Namespace {
    if tag == "svg" {
        return Namespace::Svg;
    }
    if tag == "math" {
        return Namespace::Math;
    }
    let Some(parent) = parent else {
        return Namespace::Html;
    };
    let element = doc.element(parent);
    match element.namespace {
        Namespace::Html => Namespace::Html,
        Namespace::Svg => {
            if matches!(element.tag.as_str(), "foreignobject" | "desc" | "title") {
                Namespace::Html
            } else {
                Namespace::Svg
            }
        }
        Namespace::Math => {
            if matches!(element.tag.as_str(), "mi" | "mo" | "mn" | "ms" | "mtext") {
                Namespace::Html
            } else {
                Namespace::Math
            }
        }
    }
}

fn parse_fragment(html: &str, context: NodeId, context_tree: &Document) -> Document {
    let context_element = context_tree.element(context);
    let tag = context_element.tag.clone();
    let namespace = context_element.namespace;
    let mut tree = Tree::new("", Some(0));
    let root = new_node(&mut tree.doc, &tag, namespace, None);
    // The synthetic context node is the fragment root; its owner document
    // supplies the implicit shell so helpers stay total.
    tree.doc.roots = vec![root];
    tree.stack = vec![root];
    tree.phase = Phase::InBody;
    tree.html = html;
    let _ = &mut tree.doc.html;
    for token in Tokenizer::new(html).tokens() {
        tree.process(token);
    }
    tree.finish();
    // Give the caller a document whose root is the context element.
    let mut doc = tree.doc;
    doc.html = root;
    doc.head = root;
    doc.body = root;
    doc
}

impl<'a> Tree<'a> {
    fn new(html: &'a str, fragment: Option<NodeId>) -> Self {
        let mut doc = Document {
            nodes: Vec::new(),
            roots: Vec::new(),
            html: 0,
            head: 0,
            body: 0,
        };
        let html_id = new_node(&mut doc, "html", Namespace::Html, None);
        doc.html = html_id;
        doc.roots.push(html_id);
        let head_id = new_node(&mut doc, "head", Namespace::Html, None);
        let body_id = new_node(&mut doc, "body", Namespace::Html, None);
        doc.head = head_id;
        doc.body = body_id;
        Self {
            doc,
            stack: Vec::new(),
            phase: Phase::BeforeHtml,
            html,
            fragment,
        }
    }

    fn finish(&mut self) {
        if self.fragment.is_some() {
            return;
        }
        // Keep the document shell total: head and body are always present.
        let html = self.doc.html;
        let head = self.doc.head;
        let body = self.doc.body;
        if !self.doc.element_children(html).contains(&head) {
            append(&mut self.doc, html, head);
        }
        if !self.doc.element_children(html).contains(&body) {
            append(&mut self.doc, html, body);
        }
    }

    fn current(&self) -> Option<NodeId> {
        self.stack.last().copied()
    }

    fn current_namespace(&self) -> Namespace {
        self.current()
            .map_or(Namespace::Html, |id| self.doc.element(id).namespace)
    }

    fn pop_through(&mut self, at: usize) {
        self.stack.truncate(at);
    }

    fn close_tag_if_open(&mut self, tag: &str) -> bool {
        let Some(at) = self.stack.iter().rposition(|id| {
            self.doc.tag(*id) == tag && self.doc.element(*id).namespace == Namespace::Html
        }) else {
            return false;
        };
        self.stack.truncate(at);
        true
    }

    fn close_p_if_open(&mut self) {
        for (index, id) in self.stack.iter().enumerate().rev() {
            let tag = self.doc.tag(*id);
            if matches!(
                tag,
                "button" | "table" | "td" | "th" | "caption" | "template" | "html"
            ) {
                return;
            }
            if tag == "p" && self.doc.element(*id).namespace == Namespace::Html {
                self.stack.truncate(index);
                return;
            }
        }
    }

    fn scope_index(&self, tags: &[&str], stops: &[&str]) -> Option<usize> {
        for (index, id) in self.stack.iter().enumerate().rev() {
            let tag = self.doc.tag(*id);
            if tags.contains(&tag) {
                return Some(index);
            }
            if stops.contains(&tag) {
                return None;
            }
        }
        None
    }

    fn list_item_scope_index(&self, tags: &[&str], stops: &[&str]) -> Option<usize> {
        for (index, id) in self.stack.iter().enumerate().rev() {
            let tag = self.doc.tag(*id);
            if tags.contains(&tag) {
                return Some(index);
            }
            if stops.contains(&tag)
                || (is_special_element(tag) && !matches!(tag, "address" | "div" | "p"))
            {
                return None;
            }
        }
        None
    }

    fn table_index(&self) -> Option<usize> {
        self.stack
            .iter()
            .rposition(|id| self.doc.tag(*id) == "table")
    }

    fn process(&mut self, token: Token) {
        if self.fragment.is_some() {
            self.process_fragment(token);
            return;
        }
        match token {
            Token::Text(text) => self.text(text),
            Token::Start {
                name,
                attrs,
                self_closing,
                start,
                end,
            } => self.start(&name, attrs, self_closing, start, end),
            Token::End { name } => self.end(&name),
        }
    }

    fn text(&mut self, text: String) {
        if text.is_empty() {
            return;
        }
        match self.phase {
            Phase::BeforeHtml | Phase::BeforeHead => {
                if text.chars().all(js_space) {
                    return;
                }
                if self.phase == Phase::BeforeHtml {
                    self.phase = Phase::BeforeHead;
                }
                self.ensure_head();
                self.phase = Phase::AfterHead;
                self.text(text);
            }
            Phase::InHead => {
                if self.stack.len() > 2 || text.chars().all(js_space) {
                    if let Some(current) = self.current() {
                        append_text(&mut self.doc, current, text);
                    }
                    return;
                }
                self.leave_head();
                self.text(text);
            }
            Phase::AfterHead => {
                if text.chars().all(js_space) {
                    return;
                }
                self.enter_body();
                self.text(text);
            }
            Phase::InBody => {
                if let Some(current) = self.current() {
                    append_text(&mut self.doc, current, text);
                }
            }
        }
    }

    fn ensure_head(&mut self) {
        let html = self.doc.html;
        let head = self.doc.head;
        if self.doc.element(head).parent.is_none() {
            append(&mut self.doc, html, head);
        }
        if self.phase == Phase::BeforeHtml {
            self.phase = Phase::BeforeHead;
        }
        if self.phase == Phase::BeforeHead {
            self.stack = vec![html, head];
            self.phase = Phase::InHead;
        }
    }

    fn leave_head(&mut self) {
        let html = self.doc.html;
        if self.phase == Phase::InHead {
            self.stack = vec![html];
            self.phase = Phase::AfterHead;
        }
    }

    fn enter_body(&mut self) {
        let html = self.doc.html;
        let head = self.doc.head;
        let body = self.doc.body;
        if self.doc.element(head).parent.is_none() {
            append(&mut self.doc, html, head);
        }
        if self.doc.element(body).parent.is_none() {
            append(&mut self.doc, html, body);
        }
        if self.phase != Phase::InBody {
            self.stack = vec![html, body];
            self.phase = Phase::InBody;
        }
    }

    fn attrs_of(attrs: &[RawAttr], start: usize) -> Vec<Attr> {
        attrs
            .iter()
            .map(|attr| Attr {
                name: attr.name.clone(),
                value: attr.value.clone(),
                start: attr.start.saturating_sub(start),
                end: attr.end.saturating_sub(start),
            })
            .collect()
    }

    fn set_explicit(&mut self, id: NodeId, attrs: &[RawAttr], start: usize, end: usize) {
        let element = self.doc.element_mut(id);
        element.start_tag = Some((start, end));
        element.attrs = Self::attrs_of(attrs, start);
    }

    fn start(
        &mut self,
        name: &str,
        attrs: Vec<RawAttr>,
        self_closing: bool,
        start: usize,
        end: usize,
    ) {
        match self.phase {
            Phase::BeforeHtml => {
                if name == "html" {
                    let html = self.doc.html;
                    self.set_explicit(html, &attrs, start, end);
                    self.phase = Phase::BeforeHead;
                    return;
                }
                self.phase = Phase::BeforeHead;
                self.start(name, attrs, self_closing, start, end);
            }
            Phase::BeforeHead => {
                if name == "html" {
                    return;
                }
                if name == "head" {
                    let html = self.doc.html;
                    let head = self.doc.head;
                    if self.doc.element(head).parent.is_none() {
                        append(&mut self.doc, html, head);
                    }
                    self.set_explicit(head, &attrs, start, end);
                    self.stack = vec![html, head];
                    self.phase = Phase::InHead;
                    return;
                }
                self.ensure_head();
                self.phase = Phase::InHead;
                if name == "head" {
                    return;
                }
                self.start(name, attrs, self_closing, start, end);
            }
            Phase::InHead => {
                if name == "html" || name == "head" {
                    return;
                }
                if is_head_tag(name) || name == "template" {
                    self.normal_start(name, attrs, self_closing, start, end);
                    return;
                }
                self.leave_head();
                self.start(name, attrs, self_closing, start, end);
            }
            Phase::AfterHead => {
                if name == "html" || name == "head" {
                    return;
                }
                if name == "body" {
                    let html = self.doc.html;
                    let body = self.doc.body;
                    if self.doc.element(body).parent.is_none() {
                        append(&mut self.doc, html, body);
                    }
                    self.set_explicit(body, &attrs, start, end);
                    self.stack = vec![html, body];
                    self.phase = Phase::InBody;
                    return;
                }
                self.enter_body();
                self.start(name, attrs, self_closing, start, end);
            }
            Phase::InBody => self.start_body(name, attrs, self_closing, start, end),
        }
    }

    fn normal_start(
        &mut self,
        name: &str,
        attrs: Vec<RawAttr>,
        self_closing: bool,
        start: usize,
        end: usize,
    ) {
        let namespace = namespace_of(&self.doc, self.current(), name);
        let id = new_node(&mut self.doc, name, namespace, Some((start, end)));
        self.doc.element_mut(id).attrs = Self::attrs_of(&attrs, start);
        if let Some(parent) = self.current() {
            append(&mut self.doc, parent, id);
        } else {
            self.doc.roots.push(id);
        }
        let foreign_self_closing = self_closing && namespace != Namespace::Html;
        if (namespace == Namespace::Html && is_void(name)) || foreign_self_closing {
            return;
        }
        self.stack.push(id);
    }

    fn start_body(
        &mut self,
        name: &str,
        attrs: Vec<RawAttr>,
        self_closing: bool,
        start: usize,
        end: usize,
    ) {
        if name == "html" || name == "body" {
            return;
        }
        if self.current_namespace() != Namespace::Html
            && namespace_of(&self.doc, self.current(), name) != Namespace::Html
        {
            let breakout = matches!(
                name,
                "b" | "big"
                    | "blockquote"
                    | "body"
                    | "br"
                    | "center"
                    | "code"
                    | "dd"
                    | "div"
                    | "dl"
                    | "dt"
                    | "em"
                    | "embed"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "head"
                    | "hr"
                    | "i"
                    | "img"
                    | "li"
                    | "listing"
                    | "menu"
                    | "meta"
                    | "nobr"
                    | "ol"
                    | "p"
                    | "pre"
                    | "ruby"
                    | "s"
                    | "small"
                    | "span"
                    | "strong"
                    | "strike"
                    | "sub"
                    | "sup"
                    | "table"
                    | "tt"
                    | "u"
                    | "ul"
                    | "var"
            );
            if !breakout {
                self.normal_start(name, attrs, self_closing, start, end);
                return;
            }
            while self.current_namespace() != Namespace::Html {
                if let Some(id) = self.current()
                    && (self.doc.tag(id) == "svg" || self.doc.tag(id) == "math")
                {
                    break;
                }
                self.stack.pop();
            }
            if let Some(id) = self.current()
                && matches!(self.doc.tag(id), "svg" | "math")
            {
                self.stack.pop();
            }
        }
        if name == "template" {
            self.normal_start(name, attrs, self_closing, start, end);
            return;
        }
        if is_table_part(name) {
            self.start_table(name, attrs, self_closing, start, end);
            return;
        }
        if closes_p(name) {
            self.close_p_if_open();
        }
        match name {
            "li" => {
                if let Some(at) = self.list_item_scope_index(&["li"], &["ul", "ol", "menu", "html"])
                {
                    self.pop_through(at);
                }
            }
            "dd" | "dt" => {
                if let Some(at) = self.list_item_scope_index(&["dd", "dt"], &["dl", "html"]) {
                    self.pop_through(at);
                }
            }
            _ if is_heading(name) => {
                if self
                    .current()
                    .is_some_and(|id| is_heading(self.doc.tag(id)))
                {
                    self.stack.pop();
                }
            }
            "button" => {
                if let Some(at) = self.scope_index(&["button"], &["html", "table", "td", "th"]) {
                    self.pop_through(at);
                }
            }
            "option" => {
                if self
                    .current()
                    .is_some_and(|id| self.doc.tag(id) == "option")
                {
                    self.stack.pop();
                }
            }
            "optgroup" => {
                if self
                    .current()
                    .is_some_and(|id| self.doc.tag(id) == "option")
                {
                    self.stack.pop();
                }
                if self
                    .current()
                    .is_some_and(|id| self.doc.tag(id) == "optgroup")
                {
                    self.stack.pop();
                }
            }
            "a" => {
                if let Some(at) = self.scope_index(&["a"], &["html", "table", "td", "th"]) {
                    self.stack.truncate(at);
                }
            }
            _ => {}
        }
        self.normal_start(name, attrs, self_closing, start, end);
    }

    fn start_table(
        &mut self,
        name: &str,
        attrs: Vec<RawAttr>,
        self_closing: bool,
        start: usize,
        end: usize,
    ) {
        if name == "table" {
            self.close_p_if_open();
            self.normal_start(name, attrs, self_closing, start, end);
            return;
        }
        let Some(table_at) = self.table_index() else {
            // Outside a table parse5 drops table parts (rows, cells).
            return;
        };
        match name {
            "caption" | "colgroup" | "tbody" | "thead" | "tfoot" => {
                self.stack.truncate(table_at + 1);
                self.normal_start(name, attrs, self_closing, start, end);
            }
            "col" => {
                if self
                    .current()
                    .is_none_or(|id| self.doc.tag(id) != "colgroup")
                {
                    let table = self.stack[table_at];
                    let group = new_node(&mut self.doc, "colgroup", Namespace::Html, None);
                    append(&mut self.doc, table, group);
                    self.stack.truncate(table_at + 1);
                    self.stack.push(group);
                }
                self.normal_start(name, attrs, self_closing, start, end);
            }
            "tr" => {
                let section = self.stack[table_at + 1..]
                    .iter()
                    .position(|id| TABLE_SECTIONS.contains(&self.doc.tag(*id)))
                    .map(|offset| table_at + 1 + offset);
                match section {
                    Some(at) => self.stack.truncate(at + 1),
                    None => {
                        let table = self.stack[table_at];
                        let group = new_node(&mut self.doc, "tbody", Namespace::Html, None);
                        append(&mut self.doc, table, group);
                        self.stack.truncate(table_at + 1);
                        self.stack.push(group);
                    }
                }
                let row = new_node(&mut self.doc, "tr", Namespace::Html, Some((start, end)));
                self.doc.element_mut(row).attrs = Self::attrs_of(&attrs, start);
                if let Some(parent) = self.current() {
                    append(&mut self.doc, parent, row);
                }
                self.stack.push(row);
            }
            "td" | "th" => {
                let row = self.stack[table_at + 1..]
                    .iter()
                    .rposition(|id| self.doc.tag(*id) == "tr")
                    .map(|offset| table_at + 1 + offset);
                match row {
                    Some(at) => self.stack.truncate(at + 1),
                    None => {
                        let section = self.stack[table_at + 1..]
                            .iter()
                            .position(|id| TABLE_SECTIONS.contains(&self.doc.tag(*id)))
                            .map(|offset| table_at + 1 + offset);
                        let parent = match section {
                            Some(at) => {
                                self.stack.truncate(at + 1);
                                self.stack[at]
                            }
                            None => {
                                let table = self.stack[table_at];
                                let group = new_node(&mut self.doc, "tbody", Namespace::Html, None);
                                append(&mut self.doc, table, group);
                                self.stack.truncate(table_at + 1);
                                self.stack.push(group);
                                group
                            }
                        };
                        let row = new_node(&mut self.doc, "tr", Namespace::Html, None);
                        append(&mut self.doc, parent, row);
                        self.stack.push(row);
                    }
                }
                self.normal_start(name, attrs, self_closing, start, end);
            }
            _ => {
                // Other content inside a table is fostered before it by parse5;
                // append it to the current node instead of dropping it.
                self.normal_start(name, attrs, self_closing, start, end);
            }
        }
    }

    fn end(&mut self, name: &str) {
        match self.phase {
            Phase::BeforeHtml | Phase::BeforeHead => {}
            Phase::InHead => {
                if name == "head" {
                    self.leave_head();
                    return;
                }
                if name == "template" {
                    self.close_tag_if_open("template");
                    return;
                }
                if name == "body" || name == "html" || name == "br" {
                    self.leave_head();
                    return;
                }
                if let Some(at) = self.stack.iter().rposition(|id| self.doc.tag(*id) == name)
                    && at > 1
                {
                    self.stack.truncate(at);
                }
            }
            Phase::AfterHead => {
                if name == "template" {
                    self.close_tag_if_open("template");
                }
            }
            Phase::InBody => self.end_body(name),
        }
    }

    fn end_body(&mut self, name: &str) {
        if name == "body" || name == "html" {
            return;
        }
        if name == "template" {
            self.close_tag_if_open("template");
            return;
        }
        if name == "p" {
            if !self.close_tag_if_open("p") {
                // An unmatched </p> is an implied empty paragraph in parse5;
                // it carries no source and never matters to a selector.
            }
            return;
        }
        if matches!(
            name,
            "td" | "th" | "tr" | "tbody" | "thead" | "tfoot" | "table" | "caption" | "colgroup"
        ) && self.table_index().is_none()
        {
            return;
        }
        if let Some(at) = self.stack.iter().rposition(|id| {
            self.doc.tag(*id) == name && self.doc.element(*id).namespace == Namespace::Html
        }) {
            if at >= 2 {
                self.stack.truncate(at);
            } else if at == 1 {
                // Closing body: parse5 keeps the body open for trailing content.
                self.stack.truncate(2);
            }
            return;
        }
        if let Some(at) = self.stack.iter().rposition(|id| {
            self.doc.tag(*id) == name && self.doc.element(*id).namespace != Namespace::Html
        }) && at >= 2
        {
            self.stack.truncate(at);
        }
    }

    fn process_fragment(&mut self, token: Token) {
        match token {
            Token::Text(text) => self.text(text),
            Token::Start {
                name,
                attrs,
                self_closing,
                start,
                end,
            } => {
                if name == "html" || name == "body" || name == "head" {
                    return;
                }
                if is_table_part(&name) && self.table_index().is_none() {
                    self.normal_start(&name, attrs, self_closing, start, end);
                } else {
                    self.start_body(&name, attrs, self_closing, start, end);
                }
            }
            Token::End { name } => {
                if name == "body" || name == "html" {
                    return;
                }
                if is_table_part(&name) && self.table_index().is_none() {
                    self.close_tag_if_open(&name);
                } else {
                    self.end_body(&name);
                }
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* Selectors                                                          */
/* ------------------------------------------------------------------ */

type ElementId = NodeId;

/// CSS.escape's output back to the identifier: `\31 abc` → `1abc`, `\.` → `.`.
fn unescape_ident(escaped: &str) -> String {
    let chars: Vec<char> = escaped.chars().collect();
    let mut out = String::with_capacity(escaped.len());
    let mut at = 0;
    while at < chars.len() {
        let letter = chars[at];
        if letter != '\\' {
            out.push(letter);
            at += 1;
            continue;
        }
        at += 1;
        if at >= chars.len() {
            break;
        }
        let next = chars[at];
        if next.is_ascii_hexdigit() {
            let mut hex = String::new();
            while at < chars.len() && hex.len() < 6 && chars[at].is_ascii_hexdigit() {
                hex.push(chars[at]);
                at += 1;
            }
            if at < chars.len() && chars[at] == ' ' {
                at += 1;
            }
            if let Ok(code) = u32::from_str_radix(&hex, 16) {
                let letter = if code > 0x10ffff {
                    '\u{fffd}'
                } else {
                    char::from_u32(code).unwrap_or('\u{fffd}')
                };
                out.push(letter);
            }
        } else {
            out.push(next);
            at += 1;
        }
    }
    out
}

/// The id an `[data-doop-id="..."]` selector names, or none for any other selector.
fn element_id_selector(selector: &str) -> Option<&str> {
    let prefix = "[data-doop-id=\"";
    let rest = selector.strip_prefix(prefix)?.strip_suffix("\"]")?;
    if is_element_id(rest) {
        Some(rest)
    } else {
        None
    }
}

struct Step {
    tag: String,
    nth: usize,
}

fn parse_step(raw: &str) -> Option<Step> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return None;
    }
    let mut at = 1;
    while at < bytes.len()
        && (bytes[at].is_ascii_alphanumeric() || bytes[at] == b'_' || bytes[at] == b'-')
    {
        at += 1;
    }
    let tag = raw[..at].to_ascii_lowercase();
    let rest = &raw[at..];
    if rest.is_empty() {
        return Some(Step { tag, nth: 1 });
    }
    let suffix = rest.strip_prefix(":nth-of-type(")?.strip_suffix(')')?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let nth = suffix.parse::<usize>().ok()?;
    Some(Step { tag, nth })
}

fn split_path(selector: &str) -> Vec<String> {
    let mut steps = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = selector.chars().collect();
    let mut at = 0;
    while at < chars.len() {
        let letter = chars[at];
        if letter == '\\' && at + 1 < chars.len() {
            current.push(letter);
            at += 1;
            current.push(chars[at]);
        } else if letter == '>' {
            steps.push(js_trim(&current).to_owned());
            current.clear();
        } else {
            current.push(letter);
        }
        at += 1;
    }
    steps.push(js_trim(&current).to_owned());
    steps
}

fn walk_path(doc: &Document, from: Option<ElementId>, steps: &[String]) -> Option<ElementId> {
    let mut node = from;
    for raw in steps {
        let parent = node?;
        let step = parse_step(raw)?;
        node = doc.nth_of_type(parent, &step.tag, step.nth);
    }
    node
}

fn resolve(doc: &Document, selector: &str) -> Option<ElementId> {
    let trimmed = js_trim(selector);
    if let Some(id) = element_id_selector(trimmed) {
        return doc.find_by_element_id(id);
    }
    let steps = split_path(trimmed);
    let first = steps.first()?;
    if let Some(id) = first.strip_prefix('#') {
        let found = doc.find_by_id(&unescape_ident(id))?;
        return walk_path(doc, Some(found), &steps[1..]);
    }
    let html = doc.html;
    let from_root = if first.eq_ignore_ascii_case("html") {
        walk_path(doc, Some(html), &steps[1..])
    } else {
        walk_path(doc, Some(html), &steps)
    };
    if from_root.is_some() {
        return from_root;
    }
    let body = doc.nth_of_type(html, "body", 1)?;
    walk_path(doc, Some(body), &steps)
}

/* ------------------------------------------------------------------ */
/* Component templates                                                */
/* ------------------------------------------------------------------ */

pub(crate) struct TemplateElement {
    pub tag: String,
    pub attrs: Vec<(String, String)>,
}

impl TemplateElement {
    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

/// The elements of a component template in the order `partsOf` visits them:
/// the root, then each sibling from the last to the first, depth first.
pub(crate) fn template_elements(template: &str) -> Vec<TemplateElement> {
    let mut context_doc = Document {
        nodes: Vec::new(),
        roots: Vec::new(),
        html: 0,
        head: 0,
        body: 0,
    };
    let context = new_node(&mut context_doc, "body", Namespace::Html, None);
    let fragment = parse_fragment(template, context, &context_doc);
    let Some(root) = fragment.element_children(fragment.html).first().copied() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(id) = stack.pop() {
        let element = fragment.element(id);
        out.push(TemplateElement {
            tag: adjusted_tag_name(element.namespace, &element.tag),
            attrs: element
                .attrs
                .iter()
                .map(|attr| (attr.name.clone(), attr.value.clone()))
                .collect(),
        });
        stack.extend(fragment.element_children(id));
    }
    out
}

fn adjusted_tag_name(namespace: Namespace, tag: &str) -> String {
    if namespace != Namespace::Svg {
        return tag.to_owned();
    }
    const SVG_NAMES: [(&str, &str); 36] = [
        ("altglyph", "altGlyph"),
        ("altglyphdef", "altGlyphDef"),
        ("altglyphitem", "altGlyphItem"),
        ("animatecolor", "animateColor"),
        ("animatemotion", "animateMotion"),
        ("animatetransform", "animateTransform"),
        ("clippath", "clipPath"),
        ("feblend", "feBlend"),
        ("fecolormatrix", "feColorMatrix"),
        ("fecomponenttransfer", "feComponentTransfer"),
        ("fecomposite", "feComposite"),
        ("feconvolvematrix", "feConvolveMatrix"),
        ("fediffuselighting", "feDiffuseLighting"),
        ("fedisplacementmap", "feDisplacementMap"),
        ("fedistantlight", "feDistantLight"),
        ("feflood", "feFlood"),
        ("fefunca", "feFuncA"),
        ("fefuncb", "feFuncB"),
        ("fefuncg", "feFuncG"),
        ("fefuncr", "feFuncR"),
        ("fegaussianblur", "feGaussianBlur"),
        ("feimage", "feImage"),
        ("femerge", "feMerge"),
        ("femergenode", "feMergeNode"),
        ("femorphology", "feMorphology"),
        ("feoffset", "feOffset"),
        ("fepointlight", "fePointLight"),
        ("fespecularlighting", "feSpecularLighting"),
        ("fespotlight", "feSpotLight"),
        ("fetile", "feTile"),
        ("feturbulence", "feTurbulence"),
        ("foreignobject", "foreignObject"),
        ("glyphref", "glyphRef"),
        ("lineargradient", "linearGradient"),
        ("radialgradient", "radialGradient"),
        ("textpath", "textPath"),
    ];
    SVG_NAMES
        .iter()
        .find(|(lower, _)| *lower == tag)
        .map_or_else(|| tag.to_owned(), |(_, name)| (*name).to_owned())
}

/* ------------------------------------------------------------------ */
/* Stamping                                                           */
/* ------------------------------------------------------------------ */

fn identifying_attrs(doc: &Document, id: NodeId) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for attr in &doc.element(id).attrs {
        let name = attr.name.to_ascii_lowercase();
        if name != ELEMENT_ID_ATTR && !name.starts_with("data-v-") {
            out.push((name, attr.value.clone()));
        }
    }
    out
}

fn matches_snippet(doc: &Document, id: NodeId, snippet: &str) -> bool {
    let (tag, namespace) = doc
        .element(id)
        .parent
        .and_then(|parent| match &doc.nodes[parent] {
            Node::Element(element) => Some((element.tag.clone(), element.namespace)),
            Node::Text(_) => None,
        })
        .unwrap_or_else(|| ("body".to_owned(), Namespace::Html));
    let mut context_doc = Document {
        nodes: Vec::new(),
        roots: Vec::new(),
        html: 0,
        head: 0,
        body: 0,
    };
    let context = new_node(&mut context_doc, &tag, namespace, None);
    let fragment = parse_fragment(snippet, context, &context_doc);
    let children = fragment.element_children(fragment.html);
    let Some(live) = children.first().copied() else {
        return true;
    };
    if !snippet.contains('>') {
        return true;
    }
    if !fragment.tag(live).eq_ignore_ascii_case(doc.tag(id)) {
        return false;
    }
    let saved = identifying_attrs(doc, id);
    let seen = identifying_attrs(&fragment, live);
    if saved.len() != seen.len() {
        return false;
    }
    for (name, value) in &saved {
        if seen
            .iter()
            .find(|(other, _)| other == name)
            .map(|(_, other)| other)
            != Some(value)
        {
            return false;
        }
    }
    snippet.ends_with("...") || fragment.text_of(live) == doc.text_of(id)
}

/// Give the element a selector names a stable id: the one it carries, or a
/// fresh one written into its start tag. Mirrors `stampElementId`.
pub(crate) fn stamp_element_id(
    html: &str,
    selector: &str,
    like: Option<&str>,
) -> Option<(String, String)> {
    let doc = parse(html);
    let id = resolve(&doc, selector)?;
    if let Some(like) = like
        && !matches_snippet(&doc, id, like)
    {
        return None;
    }
    if let Some(existing) = doc.attr(id, ELEMENT_ID_ATTR)
        && is_element_id(existing)
    {
        return Some((html.to_owned(), existing.to_owned()));
    }
    let element = doc.element(id);
    let (start, end) = element.start_tag?;
    let new_id = new_element_id()?;
    let insert_at = if element.attrs.is_empty() {
        (start + 1 + element.tag.len()).min(html.len())
    } else {
        element
            .attrs
            .iter()
            .map(|attr| start + attr.end)
            .max()
            .unwrap_or(start + 1 + element.tag.len())
            .min(html.len())
    };
    let mut open = String::with_capacity(end - start + new_id.len() + 16);
    open.push_str(&html[start..insert_at]);
    open.push(' ');
    open.push_str(ELEMENT_ID_ATTR);
    open.push_str("=\"");
    open.push_str(&new_id);
    open.push('"');
    open.push_str(&html[insert_at..end]);
    if let Some(stale) = element
        .attrs
        .iter()
        .find(|attr| attr.name == ELEMENT_ID_ATTR)
    {
        let from = stale.start;
        let to = stale.end.min(open.len());
        if from <= to {
            let head = open[..from].trim_end_matches(js_space);
            let mut rebuilt = String::with_capacity(open.len());
            rebuilt.push_str(head);
            rebuilt.push_str(&open[to..]);
            open = rebuilt;
        }
    }
    let mut next = String::with_capacity(html.len() + new_id.len() + 16);
    next.push_str(&html[..start]);
    next.push_str(&open);
    next.push_str(&html[end..]);
    has_element_id(&next, &new_id).then_some((next, new_id))
}

/// Whether a stamped element is still in the HTML, by its parsed attribute.
pub(crate) fn has_element_id(html: &str, id: &str) -> bool {
    parse(html).find_by_element_id(id).is_some()
}

fn clip_label(text: &str) -> String {
    let trimmed = js_trim(text);
    let units = trimmed.encode_utf16().count();
    if units <= 60 {
        return trimmed.to_owned();
    }
    let mut out = String::new();
    let mut used = 0;
    for letter in trimmed.chars() {
        let width = letter.len_utf16();
        if used + width > 59 {
            break;
        }
        out.push(letter);
        used += width;
    }
    out.push('…');
    out
}

/// How the Layers panel names the element a selector resolves to.
pub(crate) fn element_label(html: &str, selector: &str) -> Option<String> {
    let doc = parse(html);
    let id = resolve(&doc, selector)?;
    let named = doc
        .attr(id, "data-doop-name")
        .map(js_trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            doc.attr(id, "data-name")
                .map(js_trim)
                .filter(|value| !value.is_empty())
        });
    if let Some(named) = named {
        return Some(clip_label(named));
    }
    let leaf = doc
        .children_of(id)
        .iter()
        .all(|child| match &doc.nodes[*child] {
            Node::Element(_) => false,
            Node::Text(_) => true,
        });
    if leaf {
        let text = doc.text_of(id);
        let text = js_trim(&text);
        if !text.is_empty() {
            return Some(clip_label(text));
        }
    }
    let tag = doc.tag(id);
    let id_attr = doc.attr(id, "id");
    let first_class = doc
        .attr(id, "class")
        .and_then(|value| value.split_whitespace().next());
    let suffix = match (id_attr, first_class) {
        (Some(id), _) => format!("#{id}"),
        (None, Some(class)) => format!(".{class}"),
        (None, None) => String::new(),
    };
    Some(clip_label(&format!("{tag}{suffix}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HTML: &str = r#"<!doctype html>
<html><head><style>p { color: red }</style></head>
<body>
  <main class="hero">
    <h1>Title</h1>
    <p>First</p>
    <p class="lead" data-x='1'>Second</p>
    <img src="a.png"/>
  </main>
  <section id="price:usd"><button>Buy</button></section>
</body></html>"#;

    #[test]
    fn references_match_html5ever() {
        for (name, &(a, b)) in html5ever::data::NAMED_ENTITIES.entries() {
            if a == 0 {
                continue;
            }
            let expected: String = [a, b]
                .into_iter()
                .filter(|n| *n != 0)
                .filter_map(char::from_u32)
                .collect();
            assert_eq!(
                decode_entities(&format!("&{name}"), false),
                expected,
                "{name}"
            );
        }
    }

    #[test]
    fn references_follow_html_text_and_attribute_rules() {
        assert_eq!(
            decode_entities("&notin;&notit;&NotEqualTilde;&unknown;", false),
            "∉¬it;≂\u{338}&unknown;"
        );
        assert_eq!(
            decode_entities("&copy=2&copycat&copy; &#150; &#x80;", true),
            "&copy=2&copycat© – €"
        );
        assert_eq!(decode_entities("a\r\nb\rc&#13;", true), "a\nb\nc\r");
        let (html, _) =
            stamp_element_id("<!--><p>First</p><!-- --><p>Second</p>", "body > p", None)
                .expect("first paragraph");
        assert!(html.starts_with("<!--><p data-doop-id="));
    }

    #[test]
    fn ids_are_six_lowercase_alphanumerics() {
        let id = new_element_id().expect("id");
        assert!(is_element_id(&id));
        assert!(!is_element_id("ABCDEF"));
        assert!(!is_element_id("abcde"));
    }

    #[test]
    fn stamps_the_start_tag_by_offset_and_nothing_else() {
        let html = HTML;
        let (next, id) = stamp_element_id(
            html,
            "body:nth-of-type(1) > main:nth-of-type(1) > p:nth-of-type(2)",
            None,
        )
        .expect("stamped");
        assert!(is_element_id(&id));
        assert_eq!(
            next,
            html.replace(
                r#"<p class="lead" data-x='1'>"#,
                &format!(r#"<p class="lead" data-x='1' data-doop-id="{id}">"#)
            )
        );
        assert!(has_element_id(&next, &id));
        assert!(!has_element_id(html, &id));
    }

    #[test]
    fn keeps_an_existing_id_and_finds_it_by_selector() {
        let (once, first) =
            stamp_element_id(HTML, "body > main > h1", None).expect("element should resolve");
        let (twice, id) =
            stamp_element_id(&once, "body > main > h1", None).expect("element should resolve");
        assert_eq!(twice, once);
        assert_eq!(id, first);
        let selector = format!(r#"[data-doop-id="{first}"]"#);
        assert_eq!(
            stamp_element_id(&once, &selector, None)
                .expect("element should resolve")
                .1,
            first
        );
        assert_eq!(
            stamp_element_id(&once, "body > main > h1", Some(""))
                .expect("element should resolve")
                .1,
            first
        );
    }

    #[test]
    fn resolves_escaped_ids_and_self_closing_tags() {
        let (next, _) = stamp_element_id(HTML, r"#price\:usd > button:nth-of-type(1)", None)
            .expect("element should resolve");
        assert!(next.contains("<button data-doop-id="));
        assert!(next.contains(">Buy</button>"));
        let img = stamp_element_id(HTML, "body > main > img", None)
            .expect("element should resolve")
            .0;
        assert!(img.contains("<img src=\"a.png\" data-doop-id="));
        assert!(img.contains("\"/>"));
    }

    #[test]
    fn resolves_a_path_given_from_inside_the_body() {
        let out = stamp_element_id(HTML, "main > p:nth-of-type(1)", None)
            .expect("element should resolve")
            .0;
        assert!(out.contains("<p data-doop-id="));
        assert!(out.contains(">First</p>"));
    }

    #[test]
    fn refuses_a_path_that_does_not_resolve_or_an_implied_element() {
        assert!(stamp_element_id(HTML, "body > main > p:nth-of-type(3)", None).is_none());
        assert!(stamp_element_id(HTML, "#nope > p", None).is_none());
        assert!(stamp_element_id(HTML, ".hero p", None).is_none());
        assert!(stamp_element_id(HTML, "[invalid", None).is_none());
        assert!(stamp_element_id("<p>no body tag</p>", "body", None).is_none());
        assert!(stamp_element_id(HTML, r#"[data-doop-id="zzzzzz"]"#, None).is_none());
        assert!(stamp_element_id(HTML, r"#\ffffff > p", None).is_none());
    }

    #[test]
    fn stamps_a_fragment_without_a_document_shell() {
        let (next, id) = stamp_element_id(
            "<h1>Hi</h1><p>There</p>",
            "body:nth-of-type(1) > p:nth-of-type(1)",
            None,
        )
        .expect("element should resolve");
        assert_eq!(
            next,
            format!("<h1>Hi</h1><p data-doop-id=\"{id}\">There</p>")
        );
    }

    #[test]
    fn replaces_a_malformed_id_however_it_was_spelled() {
        let (next, _) = stamp_element_id(r#"<p data-doop-id="BAD">x</p>"#, "body > p", None)
            .expect("element should resolve");
        assert!(next.starts_with("<p data-doop-id=\""));
        assert!(next.ends_with("\">x</p>"));
        assert!(!next.contains("BAD"));
        let (shouted, _) = stamp_element_id(
            r#"<p class="a" DATA-DOOP-ID = BAD title="t">x</p>"#,
            "body > p",
            None,
        )
        .expect("element should resolve");
        assert!(shouted.starts_with("<p class=\"a\" title=\"t\" data-doop-id=\""));
        assert!(shouted.ends_with("\">x</p>"));
    }

    #[test]
    fn deep_nesting_does_not_recurse() {
        let deep = format!(
            "{}<p id=\"x\">bottom</p>{}",
            "<div>".repeat(5_000),
            "</div>".repeat(5_000)
        );
        let (next, _) = stamp_element_id(&deep, "#x", None).expect("element should resolve");
        assert!(next.contains("<p id=\"x\" data-doop-id=\""));
    }

    #[test]
    fn goes_after_the_last_attribute_keeping_an_unquoted_slash() {
        let (next, id) = stamp_element_id("<p><img src=/assets/logo/></p>", "body > p > img", None)
            .expect("element should resolve");
        assert_eq!(
            next,
            format!("<p><img src=/assets/logo/ data-doop-id=\"{id}\"></p>")
        );
        let bare = stamp_element_id("<p><br/></p>", "body > p > br", None)
            .expect("element should resolve");
        assert_eq!(bare.0, format!("<p><br data-doop-id=\"{}\"/></p>", bare.1));
    }

    #[test]
    fn matches_an_unchanged_svg_element_with_namespaced_or_camel_case_attrs() {
        let svg = r##"<svg><use xlink:href="#icon"></use><text textLength="40">Hi</text></svg>"##;
        assert!(
            stamp_element_id(
                svg,
                "body > svg > use",
                Some(r##"<use xlink:href="#icon"></use>"##)
            )
            .is_some()
        );
        assert!(
            stamp_element_id(
                svg,
                "body > svg > text",
                Some(r#"<text textLength="40">Hi</text>"#)
            )
            .is_some()
        );
        assert!(
            stamp_element_id(
                svg,
                "body > svg > use",
                Some(r##"<use xlink:href="#other"></use>"##)
            )
            .is_none()
        );
    }

    #[test]
    fn duplicate_stale_attributes_follow_the_parser() {
        let (next, _) = stamp_element_id(
            r#"<p data-doop-id="BAD" data-doop-id="OTHER">x</p>"#,
            "body > p",
            None,
        )
        .expect("element should resolve");
        assert!(next.starts_with("<p data-doop-id=\""));
        assert!(next.ends_with("\" data-doop-id=\"OTHER\">x</p>"));
        assert!(
            stamp_element_id(
                r#"<p data-doop-id="BAD" data-doop-id="OTHER" class="a">x</p>"#,
                "body > p",
                None
            )
            .is_none()
        );
    }

    #[test]
    fn finds_an_existing_id_however_quoted_or_cased() {
        for html in [
            "<p data-doop-id='abc123'>x</p>",
            "<p data-doop-id=abc123>x</p>",
            r#"<p DATA-DOOP-ID="abc123">x</p>"#,
        ] {
            assert!(has_element_id(html, "abc123"), "{html}");
            assert_eq!(
                stamp_element_id(html, "body > p", None)
                    .expect("element should resolve")
                    .1,
                "abc123"
            );
        }
    }

    #[test]
    fn splits_a_path_only_on_unescaped_separators() {
        let html = r#"<div id="a>b"><span>in</span></div>"#;
        let (next, id) = stamp_element_id(html, r"#a\>b > span:nth-of-type(1)", None)
            .expect("element should resolve");
        assert_eq!(
            next,
            format!("<div id=\"a>b\"><span data-doop-id=\"{id}\">in</span></div>")
        );
    }

    #[test]
    fn refuses_a_saved_element_other_than_the_live_one() {
        let path = "body > main > p:nth-of-type(1)";
        assert!(stamp_element_id(HTML, path, Some(r#"<p class="fresh">Injected</p>"#)).is_none());
        assert!(stamp_element_id(HTML, path, Some("<span>First</span>")).is_none());
        assert!(stamp_element_id(HTML, path, Some(r#"<p data-v-hover="1">First</p>"#)).is_some());
        assert!(
            stamp_element_id(
                HTML,
                "body > main > p:nth-of-type(2)",
                Some(r#"<p class="lead" data-x="1">Second</p>"#)
            )
            .is_some()
        );
        assert!(stamp_element_id(HTML, path, Some(r#"<p class="fres"#)).is_some());
    }

    #[test]
    fn handles_implied_table_sections_and_nested_elements() {
        let html = "<table><tr><td>x</td></tr></table>";
        let (next, _) = stamp_element_id(
            html,
            "table:nth-of-type(1) > tbody:nth-of-type(1) > tr:nth-of-type(1) > td:nth-of-type(1)",
            None,
        )
        .expect("element should resolve");
        assert!(next.contains("<td data-doop-id="));
        let list = "<ul><li>a<li>b</ul>";
        let (next, _) = stamp_element_id(list, "body > ul > li:nth-of-type(2)", None)
            .expect("element should resolve");
        assert!(next.contains("<li data-doop-id="));
        assert!(next.ends_with(">b</ul>"));
    }

    #[test]
    fn text_of_normalizes_spaces_like_javascript() {
        let doc = parse("<p>  one\n  <b>two</b> </p>");
        let p = resolve(&doc, "body > p").expect("element should resolve");
        assert_eq!(doc.text_of(p), "one two");
    }
}
