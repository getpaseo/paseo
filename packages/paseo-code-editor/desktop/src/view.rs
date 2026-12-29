//! The `PaseoCodeEditorView` React Native host component.

use std::rc::Rc;

use gpui::{AnyElement, AppContext as _, Entity, IntoElement, Window, div};

use crate::editor::{CodeEditorSurface, Emit, InitialProps, Output, SearchStep};
use crate::shortcuts::AppShortcut;
use crate::{
    OnEditorChange, OnEditorCursor, OnEditorFocusChange, OnEditorSearchResult, OnEditorVimMode,
    PaseoCodeEditorViewChanged, PaseoCodeEditorViewContext, PaseoCodeEditorViewProps,
    PaseoCodeEditorViewSpec,
};

pub struct CodeEditorView {
    surface: Option<Entity<CodeEditorSurface>>,
    emit: Emit,
}

impl CodeEditorView {
    fn initial_props(props: &PaseoCodeEditorViewProps) -> InitialProps {
        InitialProps {
            presented: props.presented(),
            initial_content: props.initial_content().to_string(),
            initial_content_revision: props.initial_content_revision(),
            line_separator: props.line_separator().to_string(),
            language: props.language().to_string(),
            soft_wrap: props.soft_wrap(),
            vim_enabled: props.vim_enabled(),
            appearance: props.appearance().to_string(),
            app_shortcuts: props
                .app_shortcuts()
                .iter()
                .map(|shortcut| AppShortcut {
                    code: shortcut.code().to_string(),
                    shift: shortcut.shift(),
                    alt: shortcut.alt(),
                    ctrl: shortcut.ctrl(),
                    meta: shortcut.meta(),
                })
                .collect(),
        }
    }

    fn ensure_surface(
        &mut self,
        props: &PaseoCodeEditorViewProps,
        window: &mut Window,
        cx: &mut gpui::App,
    ) -> Entity<CodeEditorSurface> {
        if let Some(surface) = &self.surface {
            return surface.clone();
        }
        let initial = Self::initial_props(props);
        let emit = self.emit.clone();
        let surface = cx.new(|cx| CodeEditorSurface::new(initial, emit, window, cx));
        self.surface = Some(surface.clone());
        surface
    }
}

impl PaseoCodeEditorViewSpec for CodeEditorView {
    fn create(
        _props: &PaseoCodeEditorViewProps,
        cx: &mut PaseoCodeEditorViewContext,
    ) -> Self {
        let events = cx.event_sender();
        let emit = Rc::new(move |output| match output {
            Output::Ready => events.editor_ready(),
            Output::Change {
                text,
                content_revision,
            } => events.editor_change(OnEditorChange {
                text,
                content_revision,
            }),
            Output::Cursor { line, column } => events.editor_cursor(OnEditorCursor { line, column }),
            Output::FocusChange { focused } => {
                events.editor_focus_change(OnEditorFocusChange { focused })
            }
            Output::SearchResult {
                query,
                index,
                count,
                match_covers_top_right,
            } => events.editor_search_result(OnEditorSearchResult {
                query,
                index,
                count,
                match_covers_top_right,
            }),
            Output::VimMode { mode } => events.editor_vim_mode(OnEditorVimMode { mode }),
            Output::Save => events.editor_save(),
        });
        Self {
            surface: None,
            emit,
        }
    }

    fn update(
        &mut self,
        props: &PaseoCodeEditorViewProps,
        _changed: PaseoCodeEditorViewChanged,
        cx: &mut PaseoCodeEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        let next = Self::initial_props(props);
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.update_props(next, window, cx);
            });
        });
    }

    fn set_content(
        &mut self,
        text: String,
        content_revision: i32,
        cx: &mut PaseoCodeEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.set_content(text, content_revision, window, cx);
            });
        });
    }

    fn reveal(
        &mut self,
        line_start: i32,
        line_end: i32,
        cx: &mut PaseoCodeEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.reveal(line_start, line_end, window, cx);
            });
        });
    }

    fn search(&mut self, query: String, step: String, cx: &mut PaseoCodeEditorViewContext) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        let step = SearchStep::parse(&step);
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.search(query, step, window, cx);
            });
        });
    }

    fn replace(&mut self, replacement: String, all: bool, cx: &mut PaseoCodeEditorViewContext) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.replace(replacement, all, window, cx);
            });
        });
    }

    fn clear_search(&mut self, cx: &mut PaseoCodeEditorViewContext) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|_, app| {
            surface.update(app, |surface, cx| {
                surface.clear_search(cx);
            });
        });
    }

    fn focus(&mut self, cx: &mut PaseoCodeEditorViewContext) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.focus(window, cx);
            });
        });
    }

    fn set_find_widget_size(
        &mut self,
        width: f64,
        height: f64,
        cx: &mut PaseoCodeEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.set_find_widget_size(width as f32, height as f32, window, cx);
            });
        });
    }

    fn render(
        &mut self,
        props: &PaseoCodeEditorViewProps,
        window: &mut Window,
        cx: &mut PaseoCodeEditorViewContext,
    ) -> AnyElement {
        if let Some(app) = cx.host_mut().app() {
            let surface = self.ensure_surface(props, window, app);
            return surface.into_any_element();
        }
        div().into_any_element()
    }
}
