//! The `PaseoCodeEditorView` React Native host component.

use std::cell::RefCell;
use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext as _, Entity, FocusHandle, IntoElement, Keystroke, WeakEntity,
    Window, div,
};
use gpui_base::input::{Copy, Cut, Paste, Redo, SelectAll, Undo};
use react_native_gpui::extensions::InteractiveComponent;
use react_native_gpui::extensions::input::EditCommand;

use crate::editor::{CodeEditorSurface, Emit, InitialProps, Output, SearchStep};
use crate::shortcuts::{AppShortcut, is_app_shortcut};
use crate::{
    OnEditorChange, OnEditorCursor, OnEditorFocusChange, OnEditorSearchResult, OnEditorVimMode,
    PaseoCodeEditorViewChanged, PaseoCodeEditorViewContext, PaseoCodeEditorViewProps,
    PaseoCodeEditorViewSpec,
};

pub struct CodeEditorController {
    surface: RefCell<Option<WeakEntity<CodeEditorSurface>>>,
}

impl CodeEditorController {
    pub fn new() -> Self {
        Self {
            surface: RefCell::new(None),
        }
    }

    pub fn attach(&self, surface: &Entity<CodeEditorSurface>) {
        self.surface.replace(Some(surface.downgrade()));
    }

    fn surface(&self) -> Option<Entity<CodeEditorSurface>> {
        self.surface.borrow().as_ref()?.upgrade()
    }
}

/// Returns true for editor `Outdent`/`Indent` chords (`cmd-[`/`cmd-]` on macOS,
/// `ctrl-[`/`ctrl-]` elsewhere) that `rn-gpui`'s desktop navigation interceptor
/// would otherwise turn into `hardwareBackPress`/`hardwareForwardPress` before
/// GPUI's keymap can dispatch them to `EditorState`.
fn is_navigation_shadowed_editor_shortcut(keystroke: &Keystroke) -> bool {
    let mods = keystroke.modifiers;
    let is_secondary_only = if cfg!(target_os = "macos") {
        mods.platform && !mods.control && !mods.alt && !mods.shift
    } else {
        mods.control && !mods.platform && !mods.alt && !mods.shift
    };
    is_secondary_only && matches!(keystroke.key.as_str(), "[" | "]")
}

impl InteractiveComponent for CodeEditorController {
    fn focus_handle(&self, cx: &App) -> Option<FocusHandle> {
        let surface = self.surface()?;
        Some(surface.read(cx).focus_handle(cx))
    }

    fn takes_text(&self, _cx: &App) -> bool {
        true
    }

    fn claims_keystroke(&self, keystroke: &Keystroke, cx: &App) -> bool {
        let Some(surface) = self.surface() else {
            return false;
        };
        let surface = surface.read(cx);
        if !surface.is_presented() {
            return false;
        }
        if is_app_shortcut(keystroke, &surface.app_shortcuts().borrow()) {
            return false;
        }
        // Only claim `"Input"` bindings that `rn-gpui`'s navigation interceptor
        // would swallow ahead of GPUI's keymap. Leaving other keystrokes
        // unclaimed lets `app_menu` route Edit accelerators to
        // `on_edit_command`, lets `EditorState` receive typed/IME text through
        // its `ElementInputHandler`, and lets `appShortcuts` bubble to
        // `topKeyDown` / `KeyboardRoot`.
        is_navigation_shadowed_editor_shortcut(keystroke)
    }

    fn on_edit_command(&self, command: EditCommand, window: &mut Window, cx: &mut App) -> bool {
        let Some(surface) = self.surface() else {
            return false;
        };
        let focus = {
            let surface = surface.read(cx);
            if !surface.is_presented() {
                return false;
            }
            surface.focus_handle(cx)
        };
        match command {
            EditCommand::Undo => focus.dispatch_action(&Undo, window, cx),
            EditCommand::Redo => focus.dispatch_action(&Redo, window, cx),
            EditCommand::Cut => focus.dispatch_action(&Cut, window, cx),
            EditCommand::Copy => focus.dispatch_action(&Copy, window, cx),
            EditCommand::Paste => focus.dispatch_action(&Paste, window, cx),
            EditCommand::SelectAll => focus.dispatch_action(&SelectAll, window, cx),
            _ => return false,
        }
        true
    }
}

pub struct CodeEditorView {
    surface: Option<Entity<CodeEditorSurface>>,
    controller: Rc<CodeEditorController>,
    pending_focus: bool,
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
        self.controller.attach(&surface);
        if std::mem::take(&mut self.pending_focus) {
            // Defer until after `ensure_focus_handle` adopts the handle on frame 1
            // so `FocusRegistry` observes the focus transition.
            let weak = surface.downgrade();
            window.defer(cx, move |window, cx| {
                let _ = weak.update(cx, |surface, cx| {
                    surface.focus(window, cx);
                });
            });
        }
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
        let controller = Rc::new(CodeEditorController::new());
        cx.host_mut().set_interactive(controller.clone());
        Self {
            surface: None,
            controller,
            pending_focus: false,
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
            if !props.presented() {
                self.pending_focus = false;
            }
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
            self.pending_focus = true;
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
