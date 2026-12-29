//! Paseo visual theme parsing, CSS color decoding, CoreText font fallback,
//! and the 22-role `HighlightStyleResolver`.
//!
//! Colors are applied explicitly onto `gpui_base::input::InputEditorStyle`
//! (never relying on GPUI Kit's global Light `Theme`) so both Light and Dark
//! modes render unstyled tokens, punctuation, and parameters with Paseo's
//! configured `foreground` color.

use std::sync::Arc;

use gpui::{FontFallbacks, HighlightStyle, Hsla, SharedString, rgba};
use gpui_base::input::{
    DiagnosticColors, HighlightStyleResolver, InputEditorStyle, SharedHighlightStyleResolver,
};
use serde::Deserialize;

const DEFAULT_FONT_SIZE: f32 = 13.0;

#[cfg(target_os = "macos")]
const PLATFORM_MONOSPACE: &str = "Menlo";
#[cfg(target_os = "windows")]
const PLATFORM_MONOSPACE: &str = "Consolas";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const PLATFORM_MONOSPACE: &str = "DejaVu Sans Mono";

/// Mirrors Paseo's `EditorVisualTheme` JSON payload.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EditorAppearance {
    pub color_scheme: String,
    pub background: String,
    pub foreground: String,
    pub cursor: String,
    pub foreground_muted: String,
    pub border: String,
    pub selection: String,
    pub mono_font: String,
    pub code_font_size: f32,
    pub syntax: SyntaxPalette,
}

/// The 22 canonical roles from `packages/highlight/src/types.ts`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyntaxPalette {
    pub keyword: String,
    pub comment: String,
    pub string: String,
    pub number: String,
    pub literal: String,
    pub function: String,
    pub definition: String,
    pub class: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub tag: String,
    pub attribute: String,
    pub property: String,
    pub variable: String,
    pub operator: String,
    pub punctuation: String,
    pub regexp: String,
    pub escape: String,
    pub meta: String,
    pub heading: String,
    pub link: String,
    pub diff_addition: String,
    pub diff_deletion: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Keyword,
    Comment,
    String,
    Number,
    Literal,
    Function,
    Definition,
    Class,
    Type,
    Tag,
    Attribute,
    Property,
    Variable,
    Operator,
    Punctuation,
    Regexp,
    Escape,
    Meta,
    Heading,
    Link,
    DiffAddition,
    DiffDeletion,
    Plain,
}

/// Capture prefix table aligned with `packages/highlight/src/scope-roles.ts`
/// and `CodeBlockHighlighter.cpp`, matched by longest dotted prefix so e.g.
/// `variable.member` resolves to `Property` rather than `Variable` and `type`
/// never swallows `typename`.
const CAPTURE_MAPPINGS: &[(&str, Role)] = &[
    // Keyword
    ("keyword", Role::Keyword),
    ("keyword.control", Role::Keyword),
    ("keyword.declaration", Role::Keyword),
    ("keyword.import", Role::Keyword),
    ("keyword.operator", Role::Keyword),
    ("conditional", Role::Keyword),
    ("repeat", Role::Keyword),
    ("include", Role::Keyword),
    ("exception", Role::Keyword),
    // Comment
    ("comment", Role::Comment),
    ("comment.doc", Role::Comment),
    ("predictive", Role::Comment),
    ("hint", Role::Comment),
    // String
    ("string", Role::String),
    ("string.special", Role::String),
    ("character", Role::String),
    ("text.literal", Role::String),
    ("markup.raw", Role::String),
    // Number
    ("number", Role::Number),
    ("float", Role::Number),
    // Literal
    ("boolean", Role::Literal),
    ("constant", Role::Literal),
    ("constant.builtin", Role::Literal),
    ("string.special.symbol", Role::Literal),
    ("variant", Role::Literal),
    // Function
    ("function", Role::Function),
    ("function.method", Role::Function),
    ("method", Role::Function),
    // Definition
    ("definition", Role::Definition),
    ("function.definition", Role::Definition),
    ("method.definition", Role::Definition),
    ("property.definition", Role::Definition),
    // Class
    ("constructor", Role::Class),
    ("class", Role::Class),
    ("type.class", Role::Class),
    ("selector.class", Role::Class),
    ("tag.component.jsx", Role::Class),
    // Type
    ("type", Role::Type),
    ("type.builtin", Role::Type),
    ("type.jsdoc", Role::Type),
    ("enum", Role::Type),
    ("module", Role::Type),
    ("namespace", Role::Type),
    // Tag
    ("tag", Role::Tag),
    ("tag.jsx", Role::Tag),
    ("selector", Role::Tag),
    // Attribute
    ("attribute", Role::Attribute),
    ("attribute.jsx", Role::Attribute),
    ("tag.attribute", Role::Attribute),
    ("selector.id", Role::Attribute),
    // Property
    ("property", Role::Property),
    ("property.json_key", Role::Property),
    ("field", Role::Property),
    ("variable.member", Role::Property),
    ("string.special.key", Role::Property),
    // Variable
    ("variable", Role::Variable),
    ("variable.parameter", Role::Variable),
    ("variable.special", Role::Variable),
    ("variable.jsdoc", Role::Variable),
    ("parameter", Role::Variable),
    ("primary", Role::Variable),
    // Operator
    ("operator", Role::Operator),
    // Punctuation
    ("punctuation", Role::Punctuation),
    ("punctuation.bracket", Role::Punctuation),
    ("punctuation.bracket.html", Role::Punctuation),
    ("punctuation.bracket.jsx", Role::Punctuation),
    ("punctuation.delimiter", Role::Punctuation),
    ("punctuation.delimiter.html", Role::Punctuation),
    ("punctuation.delimiter.jsx", Role::Punctuation),
    ("punctuation.list_marker", Role::Punctuation),
    ("punctuation.markup", Role::Punctuation),
    ("punctuation.special", Role::Punctuation),
    ("delimiter", Role::Punctuation),
    // Regexp
    ("regexp", Role::Regexp),
    ("regex", Role::Regexp),
    ("string.regexp", Role::Regexp),
    ("string.regex", Role::Regexp),
    ("string.special.regex", Role::Regexp),
    // Escape
    ("escape", Role::Escape),
    ("string.escape", Role::Escape),
    // Meta
    ("meta", Role::Meta),
    ("preproc", Role::Meta),
    ("label", Role::Meta),
    ("tag.doctype", Role::Meta),
    ("keyword.jsdoc", Role::Meta),
    ("keyword.directive", Role::Meta),
    ("selector.pseudo", Role::Meta),
    // Heading
    ("heading", Role::Heading),
    ("title", Role::Heading),
    ("text.title", Role::Heading),
    ("markup.heading", Role::Heading),
    // Link
    ("link_uri", Role::Link),
    ("link_text", Role::Link),
    ("text.uri", Role::Link),
    ("text.reference", Role::Link),
    ("markup.link", Role::Link),
    // Diff
    ("diff.plus", Role::DiffAddition),
    ("addition", Role::DiffAddition),
    ("markup.inserted", Role::DiffAddition),
    ("diff.minus", Role::DiffDeletion),
    ("deletion", Role::DiffDeletion),
    ("markup.deleted", Role::DiffDeletion),
    // Plain foreground scopes
    ("none", Role::Plain),
    ("embedded", Role::Plain),
    ("text.jsx", Role::Plain),
    ("emphasis", Role::Plain),
    ("emphasis.strong", Role::Plain),
    ("emphasis.strong.italic", Role::Plain),
    ("markup.strikethrough", Role::Plain),
    ("background", Role::Plain),
    ("foreground", Role::Plain),
];

/// Resolves semantic Tree-sitter capture names using the longest dotted prefix.
pub struct ResolvedTheme {
    pub is_dark: bool,
    pub background: Hsla,
    pub foreground: Hsla,
    pub foreground_muted: Hsla,
    pub border: Hsla,
    pub cursor: Hsla,
    pub selection: Hsla,
    pub font_family: SharedString,
    pub font_fallbacks: Option<FontFallbacks>,
    pub font_size: f32,
    pub resolver: SharedHighlightStyleResolver,
}

#[derive(Clone, Debug)]
struct PaletteResolver {
    foreground: Hsla,
    keyword: Option<Hsla>,
    comment: Option<Hsla>,
    string: Option<Hsla>,
    number: Option<Hsla>,
    literal: Option<Hsla>,
    function: Option<Hsla>,
    definition: Option<Hsla>,
    class: Option<Hsla>,
    type_: Option<Hsla>,
    tag: Option<Hsla>,
    attribute: Option<Hsla>,
    property: Option<Hsla>,
    variable: Option<Hsla>,
    operator: Option<Hsla>,
    punctuation: Option<Hsla>,
    regexp: Option<Hsla>,
    escape: Option<Hsla>,
    meta: Option<Hsla>,
    heading: Option<Hsla>,
    link: Option<Hsla>,
    diff_addition: Option<Hsla>,
    diff_deletion: Option<Hsla>,
}

impl PaletteResolver {
    fn color_for_role(&self, role: Role) -> Hsla {
        let pick = |opt: Option<Hsla>| opt.unwrap_or(self.foreground);
        match role {
            Role::Keyword => pick(self.keyword),
            Role::Comment => pick(self.comment),
            Role::String => pick(self.string),
            Role::Number => pick(self.number),
            Role::Literal => pick(self.literal),
            Role::Function => pick(self.function),
            Role::Definition => pick(self.definition.or(self.function)),
            Role::Class => pick(self.class.or(self.type_)),
            Role::Type => pick(self.type_),
            Role::Tag => pick(self.tag),
            Role::Attribute => pick(self.attribute),
            Role::Property => pick(self.property),
            Role::Variable => pick(self.variable),
            Role::Operator => pick(self.operator),
            Role::Punctuation => pick(self.punctuation),
            Role::Regexp => pick(self.regexp.or(self.string)),
            Role::Escape => pick(self.escape.or(self.keyword)),
            Role::Meta => pick(self.meta.or(self.keyword)),
            Role::Heading => pick(self.heading),
            Role::Link => pick(self.link),
            Role::DiffAddition => pick(self.diff_addition),
            Role::DiffDeletion => pick(self.diff_deletion),
            Role::Plain => self.foreground,
        }
    }
}

impl HighlightStyleResolver for PaletteResolver {
    fn style(&self, name: &str) -> Option<HighlightStyle> {
        if matches!(name, "spell" | "nospell") {
            return None;
        }
        let role = role_of_capture(name);
        let color = match role {
            Some(role) => self.color_for_role(role),
            // Return Paseo's explicit foreground for unmapped captures so
            // tokens, punctuation, and parameters never fall back to an
            // opposite-polarity default.
            None => self.foreground,
        };
        Some(HighlightStyle {
            color: Some(color),
            ..Default::default()
        })
    }
}

fn role_of_capture(capture: &str) -> Option<Role> {
    let mut best_len = 0;
    let mut best_role = None;
    for &(prefix, role) in CAPTURE_MAPPINGS {
        let len = prefix.len();
        if len <= capture.len()
            && capture.starts_with(prefix)
            && (len == capture.len() || capture.as_bytes()[len] == b'.')
            && len > best_len
        {
            best_len = len;
            best_role = Some(role);
        }
    }
    best_role
}

impl EditorAppearance {
    pub fn from_json(raw: &str) -> Self {
        if raw.trim().is_empty() {
            return Self::default();
        }
        serde_json::from_str::<EditorAppearance>(raw).unwrap_or_default()
    }

    pub fn resolve(&self) -> ResolvedTheme {
        let is_dark = self.color_scheme.eq_ignore_ascii_case("dark");
        let (default_bg, default_fg, default_muted, default_border, default_selection) = if is_dark
        {
            (
                rgba(0x181b_1aff),
                rgba(0xe4e4_e7ff),
                rgba(0xa1a1_aaff),
                rgba(0x2727_2aff),
                rgba(0xffff_ff33),
            )
        } else {
            (
                rgba(0xffff_ffff),
                rgba(0x1818_1bff),
                rgba(0x7171_7aff),
                rgba(0xe4e4_e7ff),
                rgba(0x0000_0026),
            )
        };

        let background = parse_css_color(&self.background).unwrap_or_else(|| default_bg.into());
        let foreground: Hsla =
            parse_css_color(&self.foreground).unwrap_or_else(|| default_fg.into());
        let foreground_muted =
            parse_css_color(&self.foreground_muted).unwrap_or_else(|| default_muted.into());
        let border = parse_css_color(&self.border).unwrap_or_else(|| default_border.into());
        let cursor = parse_css_color(&self.cursor).unwrap_or(foreground);
        let selection = parse_css_color(&self.selection).unwrap_or_else(|| default_selection.into());

        let resolver = Arc::new(PaletteResolver {
            foreground,
            keyword: parse_css_color(&self.syntax.keyword),
            comment: parse_css_color(&self.syntax.comment),
            string: parse_css_color(&self.syntax.string),
            number: parse_css_color(&self.syntax.number),
            literal: parse_css_color(&self.syntax.literal),
            function: parse_css_color(&self.syntax.function),
            definition: parse_css_color(&self.syntax.definition),
            class: parse_css_color(&self.syntax.class),
            type_: parse_css_color(&self.syntax.type_),
            tag: parse_css_color(&self.syntax.tag),
            attribute: parse_css_color(&self.syntax.attribute),
            property: parse_css_color(&self.syntax.property),
            variable: parse_css_color(&self.syntax.variable),
            operator: parse_css_color(&self.syntax.operator),
            punctuation: parse_css_color(&self.syntax.punctuation),
            regexp: parse_css_color(&self.syntax.regexp),
            escape: parse_css_color(&self.syntax.escape),
            meta: parse_css_color(&self.syntax.meta),
            heading: parse_css_color(&self.syntax.heading),
            link: parse_css_color(&self.syntax.link),
            diff_addition: parse_css_color(&self.syntax.diff_addition),
            diff_deletion: parse_css_color(&self.syntax.diff_deletion),
        });

        let font_size = if self.code_font_size > 0.0 && self.code_font_size.is_finite() {
            self.code_font_size
        } else {
            DEFAULT_FONT_SIZE
        };

        let resolved_font = resolve_font(&self.mono_font);

        ResolvedTheme {
            is_dark,
            background,
            foreground,
            foreground_muted,
            border,
            cursor,
            selection,
            font_family: resolved_font.family,
            font_fallbacks: resolved_font.fallbacks,
            font_size,
            resolver,
        }
    }
}

/// Sub-LSB positive alpha used to suppress GPUI Kit's native caret or
/// continuous selection wash without triggering `InputEditorStyle::resolved()`'s
/// `a == 0.0` fallback to opaque `foreground` / `accent`.
///
/// `f32::MIN_POSITIVE` (~1.18e-38) stays non-zero in `f32` yet quantizes to
/// exact `0` in 8-bit, 10-bit, and 16-bit GPU framebuffers.
pub(crate) const SUPPRESSED_EDITOR_COLOR: Hsla = Hsla {
    h: 0.0,
    s: 0.0,
    l: 0.0,
    a: f32::MIN_POSITIVE,
};

/// Modal presentation overrides projected onto `InputEditorStyle`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EditorStyleOverrides {
    pub suppress_caret: bool,
    pub suppress_selection: bool,
}

impl ResolvedTheme {
    pub fn from_json(raw: &str) -> Self {
        EditorAppearance::from_json(raw).resolve()
    }

    pub fn editor_style(&self) -> InputEditorStyle {
        self.editor_style_with_overrides(EditorStyleOverrides::default())
    }

    pub fn editor_style_with_overrides(
        &self,
        overrides: EditorStyleOverrides,
    ) -> InputEditorStyle {
        let mut active_line = self.foreground;
        active_line.a = if self.is_dark { 0.04 } else { 0.03 };
        let mut invisible = self.foreground_muted;
        invisible.a = 0.35;

        InputEditorStyle {
            foreground: self.foreground,
            muted_foreground: self.foreground_muted,
            background: self.background,
            border: self.border,
            selection: if overrides.suppress_selection {
                SUPPRESSED_EDITOR_COLOR
            } else {
                self.selection
            },
            caret: if overrides.suppress_caret {
                SUPPRESSED_EDITOR_COLOR
            } else {
                self.cursor
            },
            diagnostics: DiagnosticColors {
                error: rgba(0xef44_44ff).into(),
                warning: rgba(0xf59e_0bff).into(),
                info: rgba(0x3b82_f6ff).into(),
                hint: self.foreground_muted,
            },
            highlight_styles: self.resolver.clone(),
            editor_invisible: Some(invisible),
            editor_active_line: Some(active_line),
            editor_gutter_background: Some(self.background),
            fold_icon_renderer: None,
        }
    }
}

/// Resolves a CSS font list using `rn-gpui`'s shared font resolver so quotes,
/// fallbacks, case-insensitive lookup, and `FontFallbacks` match `<Text>`.
pub fn resolve_font(css_list: &str) -> gpui::Font {
    // Empty input maps to the generic `"monospace"` token so `rn-gpui`'s
    // resolver guarantees a monospace fallback even before `TEXT_SERVICE` is
    // populated in headless tests (passing `""` with `default_fallback ==
    // PLATFORM_MONOSPACE` hits the `effective_input == default_fallback` skip
    // in `paseo-41` and returns `.SystemUIFont`).
    let input = if css_list.trim().is_empty() {
        "monospace"
    } else {
        css_list
    };
    react_native_gpui::host_component::resolve_font(input, PLATFORM_MONOSPACE)
}

/// Resolves the primary font family name for a CSS font list via [`resolve_font`].
pub fn resolve_font_family(css_list: &str) -> String {
    resolve_font(css_list).family.to_string()
}

/// Parses `#RGB`, `#RRGGBB`, `#RRGGBBAA`, `rgb(r, g, b)`, or `rgba(r, g, b, a)`.
pub fn parse_css_color(raw: &str) -> Option<Hsla> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix('#') {
        let (r, g, b, a) = match hex.len() {
            3 => {
                let r = u8::from_str_radix(&hex[0..1], 16).ok()? * 17;
                let g = u8::from_str_radix(&hex[1..2], 16).ok()? * 17;
                let b = u8::from_str_radix(&hex[2..3], 16).ok()? * 17;
                (r, g, b, 255)
            }
            6 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                (r, g, b, 255)
            }
            8 => {
                let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
                let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
                let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
                let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
                (r, g, b, a)
            }
            _ => return None,
        };
        let packed = u32::from_be_bytes([r, g, b, a]);
        return Some(rgba(packed).into());
    }

    let inner = s
        .strip_prefix("rgba(")
        .or_else(|| s.strip_prefix("rgb("))?
        .strip_suffix(')')?;
    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    if parts.len() != 3 && parts.len() != 4 {
        return None;
    }
    let r = parts[0].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let g = parts[1].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let b = parts[2].parse::<f32>().ok()?.clamp(0.0, 255.0) as u8;
    let a = if parts.len() == 4 {
        (parts[3].parse::<f32>().ok()?.clamp(0.0, 1.0) * 255.0).round() as u8
    } else {
        255
    };
    let packed = u32::from_be_bytes([r, g, b, a]);
    Some(rgba(packed).into())
}
