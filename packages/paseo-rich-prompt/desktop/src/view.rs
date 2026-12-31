//! The `PaseoPromptEditorView` React Native host component.

use std::cell::RefCell;
use std::rc::Rc;

use gpui::{
    AnyElement, App, AppContext as _, Entity, FocusHandle, IntoElement, Keystroke, WeakEntity,
    Window, div,
};
use gpui_base::input::{Copy, Cut, Redo, SelectAll, Undo};
use react_native_gpui::extensions::InteractiveComponent;
use react_native_gpui::extensions::input::EditCommand;

use crate::core::{DEFAULT_LINE_HEIGHT, DEFAULT_PAD_Y, parse_reserved_keys};
use crate::editor::{EditorConfig, EditorOutput, EmitFn, PromptEditorSurface};
use crate::pills::PillTheme;
use crate::{
    OnKeyPress, OnPaste, OnPasteError, OnRenderedLinesChange, OnSelectionChange,
    PaseoPromptEditorViewChanged, PaseoPromptEditorViewContext, PaseoPromptEditorViewProps,
    PaseoPromptEditorViewSpec,
};

pub struct PromptEditorController {
    surface: RefCell<Option<WeakEntity<PromptEditorSurface>>>,
}

impl PromptEditorController {
    pub fn new() -> Self {
        Self {
            surface: RefCell::new(None),
        }
    }

    pub fn attach(&self, surface: &Entity<PromptEditorSurface>) {
        self.surface.replace(Some(surface.downgrade()));
    }

    fn surface(&self) -> Option<Entity<PromptEditorSurface>> {
        self.surface.borrow().as_ref()?.upgrade()
    }
}

impl InteractiveComponent for PromptEditorController {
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
        if surface.is_composing_last() {
            return false;
        }
        surface.should_capture_keystroke(keystroke)
            || PromptEditorSurface::is_paste_keystroke(keystroke)
    }

    fn on_edit_command(&self, command: EditCommand, window: &mut Window, cx: &mut App) -> bool {
        let Some(surface) = self.surface() else {
            return false;
        };
        if matches!(command, EditCommand::Paste) {
            surface.update(cx, |surface, cx| {
                surface.handle_intercepted_paste(window, cx);
            });
            return true;
        }
        let focus = surface.read(cx).focus_handle(cx);
        match command {
            EditCommand::Undo => focus.dispatch_action(&Undo, window, cx),
            EditCommand::Redo => focus.dispatch_action(&Redo, window, cx),
            EditCommand::Cut => focus.dispatch_action(&Cut, window, cx),
            EditCommand::Copy => focus.dispatch_action(&Copy, window, cx),
            EditCommand::SelectAll => focus.dispatch_action(&SelectAll, window, cx),
            _ => return false,
        }
        true
    }
}

pub struct PromptEditorView {
    surface: Option<Entity<PromptEditorSurface>>,
    controller: Rc<PromptEditorController>,
    emit: EmitFn,
    last_intrinsic_height: f32,
    pending_focus: bool,
}

impl PromptEditorView {
    fn config_from_props(props: &PaseoPromptEditorViewProps) -> EditorConfig {
        let defaults = EditorConfig::default();
        let default_pills = PillTheme::default();
        let reserved_keys = props
            .reserved_keys()
            .iter()
            .map(|k| k.to_string())
            .collect::<Vec<_>>();
        EditorConfig {
            initial_text: props.initial_text().to_string(),
            initial_tokens_json: props.initial_tokens_json().to_string(),
            reset_key: props.reset_key().to_string(),
            document_key: props.document_key().to_string(),
            placeholder: props.placeholder().to_string(),
            accessibility_label: props.accessibility_label().to_string(),
            editable: props.editable(),
            auto_focus: props.auto_focus(),
            min_height: props.min_height() as f32,
            max_height: props.max_height() as f32,
            fullscreen: props.fullscreen(),
            trailing_inset: props.trailing_inset() as f32,
            font_family: if props.font_family().is_empty() {
                defaults.font_family
            } else {
                props.font_family().to_string()
            },
            font_size: props.font_size() as f32,
            line_height: props.line_height() as f32,
            text_color: EditorConfig::parse_color_or(props.text_color(), defaults.text_color),
            placeholder_color: EditorConfig::parse_color_or(
                props.placeholder_color(),
                defaults.placeholder_color,
            ),
            caret_color: EditorConfig::parse_color_or(props.caret_color(), defaults.caret_color),
            selection_color: EditorConfig::parse_color_or(
                props.selection_color(),
                defaults.selection_color,
            ),
            pill_theme: PillTheme {
                file_bg: EditorConfig::parse_color_or(
                    props.file_pill_background_color(),
                    default_pills.file_bg,
                ),
                file_fg: EditorConfig::parse_color_or(
                    props.file_pill_text_color(),
                    default_pills.file_fg,
                ),
                accent_bg: EditorConfig::parse_color_or(
                    props.accent_pill_background_color(),
                    default_pills.accent_bg,
                ),
                accent_fg: EditorConfig::parse_color_or(
                    props.accent_pill_text_color(),
                    default_pills.accent_fg,
                ),
                outline: EditorConfig::parse_color_or(
                    props.pill_outline_color(),
                    default_pills.outline,
                ),
            },
            reserve_enter: props.reserve_enter(),
            reserved_keys: parse_reserved_keys(&reserved_keys),
            has_on_paste: props.has_on_paste(),
            report_rendered_lines: props.report_rendered_lines(),
        }
    }

    fn ensure_surface(
        &mut self,
        props: &PaseoPromptEditorViewProps,
        window: &mut Window,
        cx: &mut App,
    ) -> Entity<PromptEditorSurface> {
        if let Some(surface) = &self.surface {
            return surface.clone();
        }
        let config = Self::config_from_props(props);
        let emit = self.emit.clone();
        let surface = cx.new(|cx| PromptEditorSurface::new(config, emit, window, cx));
        self.controller.attach(&surface);
        if std::mem::take(&mut self.pending_focus) {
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

impl PaseoPromptEditorViewSpec for PromptEditorView {
    fn create(
        props: &PaseoPromptEditorViewProps,
        cx: &mut PaseoPromptEditorViewContext,
    ) -> Self {
        let events = cx.event_sender();
        let emit: EmitFn = Rc::new(move |output| match output {
            EditorOutput::ChangeText { text } => events.change_text(crate::OnChangeText { text }),
            EditorOutput::SelectionChange { start, end } => {
                events.selection_change(OnSelectionChange { start, end })
            }
            EditorOutput::KeyPress {
                key,
                shift_key,
                alt_key,
                ctrl_key,
                meta_key,
                text,
                selection_start,
                selection_end,
            } => events.key_press(OnKeyPress {
                key,
                shift_key,
                alt_key,
                ctrl_key,
                meta_key,
                text,
                selection_start,
                selection_end,
            }),
            EditorOutput::Paste {
                paste_seq,
                text,
                files,
            } => {
                let files_json = serde_json::Value::Array(
                    files
                        .into_iter()
                        .map(|f| {
                            serde_json::json!({
                                "uri": f.uri,
                                "fileName": f.file_name,
                                "fileSize": f.file_size,
                                "type": f.mime_type,
                            })
                        })
                        .collect(),
                )
                .to_string();
                events.paste(OnPaste {
                    paste_seq,
                    text,
                    files_json,
                });
            }
            EditorOutput::PasteError { message } => events.paste_error(OnPasteError { message }),
            EditorOutput::Focus => events.focus(),
            EditorOutput::Blur => events.blur(),
            EditorOutput::RenderedLinesChange { lines } => {
                events.rendered_lines_change(OnRenderedLinesChange { lines })
            }
        });
        let controller = Rc::new(PromptEditorController::new());
        cx.host_mut().set_interactive(controller.clone());
        let min_h = (props.min_height() as f32).max(DEFAULT_LINE_HEIGHT + DEFAULT_PAD_Y * 2.0);
        if !props.fullscreen() {
            cx.host_mut().set_intrinsic_size(0.0, min_h);
        }
        Self {
            surface: None,
            controller,
            emit,
            last_intrinsic_height: min_h,
            pending_focus: false,
        }
    }

    fn update(
        &mut self,
        props: &PaseoPromptEditorViewProps,
        _changed: PaseoPromptEditorViewChanged,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        let next = Self::config_from_props(props);
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.update_config(next, window, cx);
            });
        });
    }

    fn focus(&mut self, cx: &mut PaseoPromptEditorViewContext) {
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

    fn blur(&mut self, cx: &mut PaseoPromptEditorViewContext) {
        self.pending_focus = false;
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.blur(window, cx);
            });
        });
    }

    fn replace_text(
        &mut self,
        text: String,
        tokens_json: String,
        selection_start: i32,
        selection_end: i32,
        undoable: bool,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.replace_text(
                    &text,
                    &tokens_json,
                    selection_start,
                    selection_end,
                    undoable,
                    window,
                    cx,
                );
            });
        });
    }

    fn set_tokens(
        &mut self,
        expected_text: String,
        tokens_json: String,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.set_tokens(&expected_text, &tokens_json, window, cx);
            });
        });
    }

    fn set_selection(
        &mut self,
        start: i32,
        end: i32,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|_window, app| {
            surface.update(app, |surface, cx| {
                surface.set_selection_utf16(start, end, cx);
            });
        });
    }

    fn reset(
        &mut self,
        initial_text: String,
        tokens_json: String,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.reset(&initial_text, &tokens_json, window, cx);
            });
        });
    }

    fn apply_paste(
        &mut self,
        paste_seq: i32,
        text_to_insert: String,
        cx: &mut PaseoPromptEditorViewContext,
    ) {
        let Some(surface) = self.surface.clone() else {
            return;
        };
        cx.with_window(|window, app| {
            surface.update(app, |surface, cx| {
                surface.apply_paste(paste_seq, &text_to_insert, window, cx);
            });
        });
    }

    fn render(
        &mut self,
        props: &PaseoPromptEditorViewProps,
        window: &mut Window,
        cx: &mut PaseoPromptEditorViewContext,
    ) -> AnyElement {
        let rendered = if let Some(app) = cx.host_mut().app() {
            let surface = self.ensure_surface(props, window, app);
            let h = surface.read(app).current_intrinsic_height(app);
            let width = surface.read(app).current_input_width(app);
            Some((surface.into_any_element(), width, h))
        } else {
            None
        };
        if let Some((element, width, h)) = rendered {
            if !props.fullscreen() && (h - self.last_intrinsic_height).abs() > 0.5 {
                self.last_intrinsic_height = h;
                cx.host_mut().set_intrinsic_size(width, h);
            }
            return element;
        }
        div().into_any_element()
    }
}
