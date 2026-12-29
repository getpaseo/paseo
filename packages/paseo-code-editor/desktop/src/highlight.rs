//! Tree-sitter highlighting adapter backed by GPUI Kit 0.10.0's
//! `SyntaxHighlighter`, its 35 bundled grammars, and extra permissive-licensed
//! grammars registered once into `LanguageRegistry`.

use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once};
use std::time::Duration;

use gpui::{Context, HighlightStyle, SharedString, Task, Window};
use gpui_base::input::{
    EditorState, FoldRange, HighlightStyleResolver, InputEdit as BaseInputEdit, InputHighlighter,
    InputHighlighterFactory, Rope,
};
use gpui_component::highlighter::{LanguageConfig, LanguageRegistry, SyntaxHighlighter};
use tree_sitter::{InputEdit, Point};

const SYNC_PARSE_TIMEOUT: Duration = Duration::from_millis(2);
const SYNC_PARSE_MAX_BYTES: usize = 256 * 1024;
const PARSE_DEBOUNCE: Duration = Duration::from_millis(150);

const VUE_HIGHLIGHTS_QUERY: &str = include_str!("../queries/vue/highlights.scm");
const VUE_INJECTIONS_QUERY: &str = include_str!("../queries/vue/injections.scm");
const HCL_HIGHLIGHTS_QUERY: &str = include_str!("../queries/hcl/highlights.scm");
const GROOVY_HIGHLIGHTS_QUERY: &str = include_str!("../queries/groovy/highlights.scm");

static EXTRA_GRAMMARS_REGISTERED: Once = Once::new();

/// Registers Paseo's extra permissive-licensed Tree-sitter grammars into Kit's
/// global `LanguageRegistry` once per process.
pub fn ensure_extra_grammars_registered() {
    EXTRA_GRAMMARS_REGISTERED.call_once(|| {
        let registry = LanguageRegistry::singleton();
        let extras: &[(&str, tree_sitter::Language, &[&str], &str, &str)] = &[
            (
                "vue",
                tree_sitter_vue_next::LANGUAGE.into(),
                &["javascript", "typescript", "tsx", "css", "scss"],
                VUE_HIGHLIGHTS_QUERY,
                VUE_INJECTIONS_QUERY,
            ),
            (
                "nix",
                tree_sitter_nix::LANGUAGE.into(),
                &["bash"],
                tree_sitter_nix::HIGHLIGHTS_QUERY,
                tree_sitter_nix::INJECTIONS_QUERY,
            ),
            (
                "hcl",
                tree_sitter_hcl::LANGUAGE.into(),
                &[],
                HCL_HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "dockerfile",
                tree_sitter_containerfile::LANGUAGE.into(),
                &["bash"],
                tree_sitter_containerfile::HIGHLIGHTS_QUERY,
                tree_sitter_containerfile::INJECTIONS_QUERY,
            ),
            (
                "dart",
                tree_sitter_dart::LANGUAGE.into(),
                &[],
                tree_sitter_dart::HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "powershell",
                tree_sitter_powershell::LANGUAGE.into(),
                &[],
                tree_sitter_powershell::HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "groovy",
                tree_sitter_groovy::LANGUAGE.into(),
                &[],
                GROOVY_HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "ini",
                tree_sitter_ini::LANGUAGE.into(),
                &[],
                tree_sitter_ini::HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "r",
                tree_sitter_r::LANGUAGE.into(),
                &[],
                tree_sitter_r::HIGHLIGHTS_QUERY,
                "",
            ),
            (
                "xml",
                tree_sitter_xml::LANGUAGE_XML.into(),
                &[],
                tree_sitter_xml::XML_HIGHLIGHT_QUERY,
                "",
            ),
            (
                "scss",
                tree_sitter_scss_modern::LANGUAGE.into(),
                &[],
                tree_sitter_scss_modern::HIGHLIGHTS_QUERY,
                "",
            ),
        ];

        for &(name, ref language, injections, highlights_query, injections_query) in extras {
            let injection_languages = injections.iter().map(|&s| s.into()).collect();
            registry.register(
                name,
                &LanguageConfig::new(
                    name,
                    language.clone(),
                    injection_languages,
                    highlights_query,
                    injections_query,
                    "",
                ),
            );
        }
    });
}

/// Maps Paseo's canonical language identifiers (and common aliases) to GPUI
/// Kit's Tree-sitter grammar names. Returns `""` for plain text.
pub fn canonical_language_name(name: &str) -> &'static str {
    match name.trim().to_ascii_lowercase().as_str() {
        "" | "text" | "plain" | "plaintext" => "",
        "astro" => "astro",
        "bash" | "sh" | "shell" | "shellscript" | "zsh" => "bash",
        "c" => "c",
        "cmake" => "cmake",
        "cpp" | "c++" | "cc" | "cxx" => "cpp",
        "csharp" | "c-sharp" | "cs" => "csharp",
        "css" | "sass" | "less" => "css",
        "dart" => "dart",
        "diff" | "patch" => "diff",
        "dockerfile" | "containerfile" => "dockerfile",
        "ejs" => "ejs",
        "elixir" | "ex" | "exs" => "elixir",
        "erb" => "erb",
        "go" | "golang" => "go",
        "graphql" | "gql" => "graphql",
        "groovy" | "gradle" => "groovy",
        "hcl" | "tf" | "tfvars" | "terraform" => "hcl",
        "html" | "htm" => "html",
        "ini" | "conf" | "properties" => "ini",
        "java" => "java",
        "javascript" | "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "jsdoc" => "jsdoc",
        "json" | "jsonc" | "json5" => "json",
        "kotlin" | "kt" | "kts" | "ktm" => "kotlin",
        "lua" => "lua",
        "make" | "makefile" => "make",
        "markdown" | "md" | "mdx" => "markdown",
        "markdown_inline" | "markdown-inline" => "markdown_inline",
        "nix" => "nix",
        "php" | "php3" | "php4" | "php5" | "phtml" => "php",
        "powershell" | "ps1" | "psm1" | "psd1" | "pwsh" => "powershell",
        "proto" | "protobuf" => "proto",
        "python" | "py" | "pyi" => "python",
        "r" => "r",
        "ruby" | "rb" => "ruby",
        "rust" | "rs" => "rust",
        "scala" => "scala",
        "scss" => "scss",
        "sql" => "sql",
        "svelte" => "svelte",
        "swift" => "swift",
        "toml" => "toml",
        "tsx" => "tsx",
        "typescript" | "ts" | "mts" | "cts" => "typescript",
        "vue" => "vue",
        "xml" => "xml",
        "yaml" | "yml" => "yaml",
        "zig" => "zig",
        _ => "",
    }
}

pub fn highlighter_factory() -> InputHighlighterFactory {
    ensure_extra_grammars_registered();
    Rc::new(|language| {
        let canonical = canonical_language_name(language);
        if canonical.is_empty() {
            return None;
        }
        LanguageRegistry::singleton()
            .language(canonical)
            .filter(|config| config.has_grammar())
            .map(|_| Box::new(TreeSitterHighlighter::new(canonical)) as Box<dyn InputHighlighter>)
    })
}

struct TreeSitterHighlighter {
    inner: Rc<RefCell<SyntaxHighlighter>>,
    parse_task: Rc<RefCell<Option<Task<()>>>>,
}

impl TreeSitterHighlighter {
    fn new(language: &str) -> Self {
        Self {
            inner: Rc::new(RefCell::new(SyntaxHighlighter::new(language))),
            parse_task: Rc::new(RefCell::new(None)),
        }
    }

    fn finish_update(
        &mut self,
        completed: bool,
        text: &Rope,
        folding: bool,
        window: &mut Window,
        cx: &mut Context<EditorState>,
    ) {
        if completed {
            self.parse_task.borrow_mut().take();
            return;
        }

        let highlighter = self.inner.clone();
        let parse_task = self.parse_task.clone();
        let language = highlighter.borrow().language().clone();
        let text = text.clone();
        let cancel = Arc::new(AtomicBool::new(false));

        let task = cx.spawn_in(window, async move |entity, cx| {
            struct CancelOnDrop(Arc<AtomicBool>);
            impl Drop for CancelOnDrop {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Relaxed);
                }
            }
            let _cancel_guard = CancelOnDrop(cancel.clone());
            cx.background_executor().timer(PARSE_DEBOUNCE).await;

            let parse_cancel = cancel.clone();
            let parsed = cx
                .background_executor()
                .spawn(async move {
                    let mut bg = SyntaxHighlighter::new(&language);
                    if parse_cancel.load(Ordering::Relaxed) {
                        return None;
                    }
                    bg.update(None, &text, None);
                    let folds = if folding {
                        bg.tree().map(extract_fold_ranges).unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    if parse_cancel.load(Ordering::Relaxed) {
                        return None;
                    }
                    Some((bg, folds))
                })
                .await;

            if let Some((bg, folds)) = parsed {
                *highlighter.borrow_mut() = bg;
                let _ = entity.update(cx, |state, cx| {
                    state.apply_highlighter_fold_candidates(folds, cx);
                });
            }
        });
        parse_task.borrow_mut().replace(task);
    }
}

impl InputHighlighter for TreeSitterHighlighter {
    fn language(&self) -> SharedString {
        self.inner.borrow().language().clone()
    }

    fn update(
        &mut self,
        edit: Option<BaseInputEdit>,
        text: &Rope,
        folding: bool,
        window: &mut Window,
        cx: &mut Context<EditorState>,
    ) {
        let edit = edit.map(to_tree_sitter_edit);
        let completed = {
            let mut highlighter = self.inner.borrow_mut();
            if text.len() > SYNC_PARSE_MAX_BYTES {
                highlighter.edit_tree(edit, text);
                false
            } else {
                highlighter.update(edit, text, Some(SYNC_PARSE_TIMEOUT))
            }
        };
        self.finish_update(completed, text, folding, window, cx);
    }

    fn styles(
        &self,
        range: &Range<usize>,
        resolver: &dyn HighlightStyleResolver,
    ) -> Vec<(Range<usize>, HighlightStyle)> {
        self.inner.borrow().styles(range, resolver)
    }

    fn fold_ranges(&self, _: &Rope) -> Vec<FoldRange> {
        self.inner
            .borrow()
            .tree()
            .map(extract_fold_ranges)
            .unwrap_or_default()
    }

    fn fold_ranges_for_edit(&self, range: Range<usize>, _: &Rope) -> Vec<FoldRange> {
        self.inner
            .borrow()
            .tree()
            .map(|tree| extract_fold_ranges_in_range(tree, range))
            .unwrap_or_default()
    }
}

fn to_tree_sitter_edit(edit: BaseInputEdit) -> InputEdit {
    InputEdit {
        start_byte: edit.start_byte,
        old_end_byte: edit.old_end_byte,
        new_end_byte: edit.new_end_byte,
        start_position: Point::new(edit.start_position.row, edit.start_position.column),
        old_end_position: Point::new(edit.old_end_position.row, edit.old_end_position.column),
        new_end_position: Point::new(edit.new_end_position.row, edit.new_end_position.column),
    }
}

fn extract_fold_ranges(tree: &tree_sitter::Tree) -> Vec<FoldRange> {
    extract_fold_ranges_in_range(tree, 0..usize::MAX)
}

fn extract_fold_ranges_in_range(
    tree: &tree_sitter::Tree,
    byte_range: Range<usize>,
) -> Vec<FoldRange> {
    fn collect(node: tree_sitter::Node, bytes: &Range<usize>, ranges: &mut Vec<FoldRange>) {
        if node.end_byte() <= bytes.start || node.start_byte() >= bytes.end {
            return;
        }
        let start = node.start_position().row;
        let end = node.end_position().row;
        if end.saturating_sub(start) < 2 {
            return;
        }
        ranges.push(FoldRange::new(start, end));
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            collect(child, bytes, ranges);
        }
    }

    let root = tree.root_node();
    let mut ranges = Vec::new();
    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        collect(child, &byte_range, &mut ranges);
    }
    ranges.sort_by_key(|range| range.start_line);
    ranges.dedup_by_key(|range| range.start_line);
    ranges
}
