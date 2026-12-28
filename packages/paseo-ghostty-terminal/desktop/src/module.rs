//! The `NativeGhosttyTerminal` TurboModule. `void` and `Promise` calls run in
//! order on the module's own thread, so parsing never blocks JS or the UI.

use std::sync::Arc;

use paseo_ghostty_vt::{CharacterWidths, CursorStyle, Palette, Rgb, TerminalOptions};
use rn_gpui_module::{log_error, ArrayBuffer, ModuleError};

use crate::screen::Highlight;
use crate::session::{FindReport, FindStep, ReportedModes, SessionRegistry, TerminalSession};
use crate::{
    shared_registry, InputModeChange, NativeGhosttyTerminalEvents, NativeGhosttyTerminalSpec,
    SearchResult, SearchStep, SessionConfig, SessionConfigCharacterWidths, TerminalPalette,
};

pub struct GhosttyTerminalModule {
    registry: Arc<SessionRegistry>,
    events: NativeGhosttyTerminalEvents,
}

impl GhosttyTerminalModule {
    fn report(&self, session_id: String, modes: Option<ReportedModes>) {
        let Some(modes) = modes else {
            return;
        };
        self.events.on_input_mode_change(InputModeChange {
            session_id,
            bracketed_paste: modes.bracketed_paste,
            focus_reporting: modes.focus_reporting,
            mouse_tracking: modes.mouse_tracking,
            alternate_screen: modes.alternate_screen,
            kitty_keyboard_flags: f64::from(modes.kitty_keyboard_flags),
        });
    }

    /// Runs `change` on an existing session. Calls for a destroyed one can still
    /// be in flight, so a missing session is not an error.
    fn with_session(
        &self,
        session_id: String,
        change: impl FnOnce(&TerminalSession) -> Option<ReportedModes>,
    ) {
        if let Some(session) = self.registry.get(&session_id) {
            let modes = change(&session);
            self.report(session_id, modes);
        }
    }
}

impl NativeGhosttyTerminalSpec for GhosttyTerminalModule {
    fn new(events: NativeGhosttyTerminalEvents) -> Self {
        GhosttyTerminalModule {
            registry: shared_registry().clone(),
            events,
        }
    }

    async fn create_session(
        &self,
        session_id: String,
        config: SessionConfig,
    ) -> Result<(), ModuleError> {
        let palette = palette(&config.theme)?;
        let highlight = highlight(&config.theme, &palette);
        let options = TerminalOptions {
            cols: config.cols as u16,
            rows: config.rows as u16,
            character_widths: match config.character_widths {
                SessionConfigCharacterWidths::Graphemes => CharacterWidths::Graphemes,
                SessionConfigCharacterWidths::Legacy => CharacterWidths::Legacy,
            },
            scrollback_lines: config.scrollback_lines as usize,
            palette,
            // Paseo's other terminals start with a blinking bar.
            cursor_style: CursorStyle::Bar,
            cursor_blink: true,
        };
        let modes = self
            .registry
            .create(&session_id, options, highlight)
            .map_err(|error| ModuleError::new(error.to_string()))?;
        self.report(session_id, modes);
        Ok(())
    }

    fn destroy_session(&self, session_id: String) {
        self.registry.destroy(&session_id);
    }

    fn write_output(&self, session_id: String, data: ArrayBuffer) {
        self.with_session(session_id, |session| session.write(&data));
    }

    fn replay_begin(&self, session_id: String) {
        self.with_session(session_id, |session| {
            session.replay_begin();
            None
        });
    }

    fn replay_data(&self, session_id: String, data: ArrayBuffer) {
        self.with_session(session_id, |session| session.write(&data));
    }

    async fn replay_end(&self, session_id: String) -> Result<(), ModuleError> {
        self.with_session(session_id, TerminalSession::replay_end);
        Ok(())
    }

    fn resize(&self, session_id: String, cols: f64, rows: f64) {
        self.with_session(session_id, |session| {
            session
                .resize(cols as u16, rows as u16)
                .unwrap_or_else(|error| failed("resize", error))
        });
    }

    fn set_theme(&self, session_id: String, theme: TerminalPalette) {
        self.with_session(session_id, |session| match palette(&theme) {
            Ok(palette) => session
                .set_theme(&palette, highlight(&theme, &palette))
                .unwrap_or_else(|error| failed("setTheme", error)),
            Err(error) => failed("setTheme", error),
        });
    }

    fn clear(&self, session_id: String) {
        self.with_session(session_id, TerminalSession::clear);
    }

    fn search(&self, session_id: String, query: String, step: SearchStep) {
        let Some(session) = self.registry.get(&session_id) else {
            return;
        };
        if query.is_empty() {
            session.end_find();
            return;
        }
        let step = match step {
            SearchStep::Current => FindStep::Current,
            SearchStep::Next => FindStep::Next,
            SearchStep::Previous => FindStep::Previous,
        };
        let events = self.events.clone();
        let found = session.find(&query, step, move |report| {
            events.on_search_result(search_result(session_id.clone(), report));
        });
        if let Err(error) = found {
            failed("search", error);
        }
    }

    fn clear_search(&self, session_id: String) {
        if let Some(session) = self.registry.get(&session_id) {
            session.end_find();
        }
    }

    async fn get_selection(&self, session_id: String) -> Result<String, ModuleError> {
        let session = self.registry.get(&session_id);
        Ok(session
            .and_then(|session| session.selected_text())
            .unwrap_or_default())
    }
}

fn search_result(session_id: String, report: FindReport) -> SearchResult {
    SearchResult {
        session_id,
        query: report.query,
        result_count: report.total as f64,
        result_index: report.current.map_or(-1.0, |index| index as f64),
        match_row: report.shown.map_or(-1.0, |shown| f64::from(shown.row)),
        match_end_column: report
            .shown
            .map_or(-1.0, |shown| f64::from(shown.end_column)),
        columns: f64::from(report.columns),
        rows: f64::from(report.rows),
    }
}

/// A `void` method has nobody to reject to.
fn failed(method: &str, error: impl std::fmt::Display) -> Option<ReportedModes> {
    log_error(
        &format!("NativeGhosttyTerminal.{method}"),
        &ModuleError::new(error.to_string()),
    );
    None
}

fn palette(theme: &TerminalPalette) -> Result<Palette, ModuleError> {
    let ansi = <[f64; 16]>::try_from(theme.ansi.as_slice())
        .map_err(|_| ModuleError::new("theme.ansi needs 16 colors".to_string()))?;
    Ok(Palette {
        foreground: color(theme.foreground),
        background: color(theme.background),
        cursor: color(theme.cursor),
        ansi: ansi.map(color),
    })
}

fn highlight(theme: &TerminalPalette, palette: &Palette) -> Highlight {
    Highlight {
        background: theme.selection_background as u32,
        foreground: theme.selection_foreground.map(color),
        // The yellow and blue that Paseo's other terminals outline matches in.
        found: palette.ansi[3],
        current: palette.ansi[4],
    }
}

fn color(rgb: f64) -> Rgb {
    let [_, r, g, b] = (rgb as u32).to_be_bytes();
    Rgb { r, g, b }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_colors_are_read_as_rgb() {
        let theme = TerminalPalette {
            foreground: f64::from(0xff_ffff),
            background: f64::from(0x10_2030),
            cursor: f64::from(0xff_ffff),
            ansi: (0..16).map(f64::from).collect(),
            selection_background: f64::from(0x33ff_ffff_u32),
            selection_foreground: None,
        };

        assert_eq!(
            palette(&theme).unwrap().background,
            Rgb {
                r: 0x10,
                g: 0x20,
                b: 0x30
            }
        );
        let highlight = highlight(&theme, &palette(&theme).unwrap());
        assert_eq!(highlight.background, 0x33ff_ffff);
        assert_eq!(highlight.foreground, None);
        assert_eq!(highlight.found, Rgb { r: 0, g: 0, b: 3 });
        assert_eq!(highlight.current, Rgb { r: 0, g: 0, b: 4 });
    }
}
