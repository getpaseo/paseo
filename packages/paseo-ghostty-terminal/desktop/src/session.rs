//! Terminals by session id, and who is looking at each. No UI framework here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use async_channel::{Receiver, Sender};
use paseo_ghostty_vt::{
    Error, LogicalLine, MouseTracking, Palette, Selection, Terminal, TerminalOptions,
};

use crate::screen::{Highlight, Screen};

mod find;

use find::Find;
pub use find::{FindReport, FindStep};

/// The most output parsed under one lock, so that a large write never holds up
/// a view for long.
const WRITE_SLICE: usize = 64 * 1024;

/// Names one render hold of a session. A terminal numbers its own holds from
/// the start, so this also says which of the session's terminals it was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HoldId {
    terminal: u64,
    hold: u64,
}

/// The input modes JS follows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReportedModes {
    pub bracketed_paste: bool,
    pub focus_reporting: bool,
    pub mouse_tracking: bool,
    pub alternate_screen: bool,
    pub kitty_keyboard_flags: u8,
}

impl ReportedModes {
    fn of(terminal: &Terminal) -> Self {
        let modes = terminal.input_modes();
        ReportedModes {
            bracketed_paste: modes.bracketed_paste,
            focus_reporting: modes.focus_reporting,
            mouse_tracking: modes.mouse_tracking != MouseTracking::None,
            alternate_screen: modes.alternate_screen,
            kitty_keyboard_flags: modes.kitty_keyboard_flags,
        }
    }
}

/// Where a turn of the wheel goes.
pub enum Wheeled {
    /// These bytes, to the program.
    Send(Vec<u8>),
    /// The viewport, by this many rows; negative is up, into the scrollback.
    Scroll(isize),
}

/// Whose a press on the grid is.
pub enum Pressed<S: FnOnce(&mut Selection<'_>)> {
    /// The program's: it is told this, and the selection goes.
    Report(Vec<u8>),
    /// The selection's, which changes this way.
    Select(S),
    /// Nobody's.
    Ignored,
}

fn clear(selection: &mut Selection<'_>) {
    if selection.is_active() {
        selection.clear();
    }
}

#[derive(Default)]
pub struct SessionRegistry {
    /// A session is listed while it has a terminal or a viewer. Lock this before
    /// a session, never after.
    sessions: Mutex<HashMap<String, Arc<TerminalSession>>>,
    next_viewer: AtomicU64,
}

impl SessionRegistry {
    pub fn get(&self, id: &str) -> Option<Arc<TerminalSession>> {
        lock(&self.sessions).get(id).cloned()
    }

    /// Gives `id` a new terminal, replacing any it had.
    pub fn create(
        &self,
        id: &str,
        options: TerminalOptions,
        highlight: Highlight,
    ) -> Result<Option<ReportedModes>, Error> {
        let terminal = Terminal::new(options)?;
        let mut sessions = lock(&self.sessions);
        let session = sessions.entry(id.to_string()).or_default();
        Ok(session.install(terminal, highlight))
    }

    /// Frees the terminal. Views of `id` stay attached.
    pub fn destroy(&self, id: &str) {
        let mut sessions = lock(&self.sessions);
        if sessions.get(id).is_some_and(|session| session.close()) {
            sessions.remove(id);
        }
    }

    /// Attaches a view to `id`, whether or not it has a terminal yet. The
    /// receiver yields when there is something new to paint.
    pub fn attach(self: &Arc<Self>, id: &str, presented: bool) -> (Viewer, Receiver<()>) {
        // One pending wakeup says everything more of them would.
        let (wake, wakeups) = async_channel::bounded(1);
        let viewer = self.next_viewer.fetch_add(1, Ordering::Relaxed);
        let mut sessions = lock(&self.sessions);
        let session = sessions.entry(id.to_string()).or_default().clone();
        // Listed with the registry locked, so a destroy cannot drop the entry
        // in between.
        lock(&session.state).viewers.push(ViewerSlot {
            id: viewer,
            presented: false,
            snapshot_stale: true,
            wake,
        });
        drop(sessions);
        session.set_presented(viewer, presented);
        let viewer = Viewer {
            registry: self.clone(),
            session,
            session_id: id.to_string(),
            id: viewer,
        };
        (viewer, wakeups)
    }

    /// How many ids have a terminal or a viewer.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        lock(&self.sessions).len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn detach(&self, id: &str, viewer: u64) {
        let mut sessions = lock(&self.sessions);
        if sessions
            .get(id)
            .is_some_and(|session| session.remove_viewer(viewer))
        {
            sessions.remove(id);
        }
    }
}

/// One view's attachment to a session, detached on drop.
pub struct Viewer {
    registry: Arc<SessionRegistry>,
    session: Arc<TerminalSession>,
    session_id: String,
    id: u64,
}

impl Viewer {
    pub fn session(&self) -> &Arc<TerminalSession> {
        &self.session
    }

    /// What to paint, or `None` without a terminal. See [`TerminalSession::screen`].
    pub fn screen(&self) -> Option<Arc<Screen>> {
        self.session.screen()
    }

    /// The hold in progress. See [`Terminal::render_hold`].
    pub fn render_hold(&self) -> Option<HoldId> {
        self.session.render_hold()
    }

    /// Stops waiting for the frame of hold `id`, and wakes every view to paint
    /// what there is of it.
    pub fn release_render_hold(&self, id: HoldId) {
        self.session.release_render_hold(id);
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Whether the user can see the view. Hidden views are never woken.
    pub fn set_presented(&self, presented: bool) {
        self.session.set_presented(self.id, presented);
    }

    /// Whether a wakeup that has arrived should still repaint. The view may
    /// have been hidden, or a replay started, since it was sent.
    pub fn claim_repaint(&self) -> bool {
        self.session.claim_repaint(self.id)
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        self.registry.detach(&self.session_id, self.id);
    }
}

#[derive(Default)]
pub struct TerminalSession {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    terminal: Option<Terminal>,
    /// How many terminals the session has been given.
    installed: u64,
    /// How many times what the session showed has been thrown away.
    erased: u64,
    /// A replay is rebuilding the terminal.
    replaying: bool,
    /// What views last painted, and keep painting during a replay.
    screen: Option<Arc<Screen>>,
    highlight: Highlight,
    modes: ReportedModes,
    viewers: Vec<ViewerSlot>,
    find: Option<Find>,
}

struct ViewerSlot {
    id: u64,
    presented: bool,
    /// The view has a change to paint once it is shown.
    snapshot_stale: bool,
    wake: Sender<()>,
}

impl ViewerSlot {
    /// Wakes the view if the user can see it, or remembers that it missed a
    /// change.
    fn wake(&mut self) {
        self.snapshot_stale = !self.presented;
        if self.presented {
            // Full means a wakeup is already on its way.
            let _ = self.wake.try_send(());
        }
    }
}

impl State {
    /// Shows a change to the terminal: wakes the viewers and tells a search
    /// to look again.
    fn repaint(&mut self) {
        if self.replaying {
            return;
        }
        if let Some(find) = &mut self.find {
            find.look_again();
        }
        self.wake_viewers();
    }

    /// Wakes the viewers, unless a replay is still building the screen up.
    fn wake_viewers(&mut self) {
        if !self.replaying {
            self.viewers.iter_mut().for_each(ViewerSlot::wake);
        }
    }

    fn select(&mut self, change: impl FnOnce(&mut Selection<'_>)) {
        let Some(terminal) = self.terminal.as_mut() else {
            return;
        };
        let before = terminal.selection().shown();
        change(&mut terminal.selection());
        if terminal.selection().shown() != before {
            self.repaint();
        }
    }

    fn render_hold(&self) -> Option<HoldId> {
        Some(HoldId {
            terminal: self.installed,
            hold: self.terminal.as_ref()?.render_hold()?,
        })
    }

    /// Brings the screen up to date, unless a replay holds it back.
    fn refresh(&mut self) {
        if self.replaying {
            return;
        }
        let Some(terminal) = self.terminal.as_mut() else {
            return;
        };
        let has_selection = terminal.selection().is_active();
        // A held frame is the one from before, and so are its matches.
        let held = terminal.render_hold().is_some();
        let matches = match &self.find {
            _ if held => None,
            Some(_) => Some(terminal.search().results().viewport),
            None => Some(Vec::new()),
        };
        if let Ok(mut frame) = terminal.frame() {
            self.screen = Some(Screen::capture(
                &mut frame,
                self.screen.as_ref(),
                self.highlight,
                has_selection,
                matches.as_deref(),
            ));
        }
    }

    /// Shows a change, unless a replay is still building it up. Returns the
    /// input modes if the change moved them.
    fn publish(&mut self) -> Option<ReportedModes> {
        if self.replaying {
            return None;
        }
        self.repaint();
        let modes = ReportedModes::of(self.terminal.as_ref()?);
        (std::mem::replace(&mut self.modes, modes) != modes).then_some(modes)
    }
}

impl TerminalSession {
    /// Feeds pty output. Sequences may be split across calls.
    pub fn write(&self, output: &[u8]) -> Option<ReportedModes> {
        for slice in output.chunks(WRITE_SLICE) {
            let mut state = lock(&self.state);
            let hold_view = !state.replaying && state.find.as_ref().is_some_and(Find::holds_view);
            let terminal = state.terminal.as_mut()?;
            if hold_view {
                terminal.write_in_place(slice);
            } else {
                terminal.write(slice);
            }
        }
        lock(&self.state).publish()
    }

    /// Resets the terminal and holds repaints until [`Self::replay_end`].
    pub fn replay_begin(&self) {
        let mut state = lock(&self.state);
        state.refresh();
        state.replaying = true;
        if let Some(terminal) = state.terminal.as_mut() {
            terminal.reset();
        }
    }

    pub fn replay_end(&self) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        if std::mem::replace(&mut state.replaying, false) {
            state.restart_find();
        }
        state.publish()
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<Option<ReportedModes>, Error> {
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_mut() else {
            return Ok(None);
        };
        let reflowed = (terminal.cols(), terminal.rows()) != (cols, rows);
        terminal.resize(cols, rows)?;
        if reflowed {
            state.restart_find();
        }
        Ok(state.publish())
    }

    pub fn set_theme(
        &self,
        palette: &Palette,
        highlight: Highlight,
    ) -> Result<Option<ReportedModes>, Error> {
        // One lock, so no view paints one theme's cells with another's selection.
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_mut() else {
            return Ok(None);
        };
        terminal.set_palette(palette)?;
        state.highlight = highlight;
        Ok(state.publish())
    }

    pub fn clear(&self) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        state.terminal.as_mut()?.reset();
        state.erased += 1;
        state.publish()
    }

    /// Changes when a new terminal or a clear replaces what the session showed.
    pub fn erased(&self) -> u64 {
        lock(&self.state).erased
    }

    /// Reads the terminal, for encoding input against its modes.
    pub fn read<T>(&self, read: impl FnOnce(&Terminal) -> T) -> Option<T> {
        lock(&self.state).terminal.as_ref().map(read)
    }

    /// The line through a cell of the viewport, or `None` while the screen
    /// shown lags behind the terminal: during a replay, or a program's
    /// unfinished frame.
    pub fn painted_line(&self, column: u16, row: u16) -> Option<Option<LogicalLine>> {
        let state = lock(&self.state);
        let terminal = state.terminal.as_ref()?;
        if state.replaying || terminal.render_hold().is_some() {
            return None;
        }
        Some(terminal.logical_line(column, row))
    }

    /// The text there is to copy, or `None` with no selected text.
    pub fn selected_text(&self) -> Option<String> {
        // Ghostty reads a selection through its mutable handle.
        let text = lock(&self.state).terminal.as_mut()?.selection().text();
        text.filter(|text| !text.is_empty())
    }

    /// Changes what is selected, and wakes the views if that shows.
    pub fn select(&self, change: impl FnOnce(&mut Selection<'_>)) {
        lock(&self.state).select(change);
    }

    /// Drops the selection, if there is one. A following Shift+click still
    /// extends from where the last press was.
    pub fn clear_selection(&self) {
        self.select(clear);
    }

    /// Lets `route` decide whose a press is and carries that out before the
    /// terminal can change. Returns what to send the program.
    pub fn press<S: FnOnce(&mut Selection<'_>)>(
        &self,
        route: impl FnOnce(&Terminal) -> Pressed<S>,
    ) -> Vec<u8> {
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_ref() else {
            return Vec::new();
        };
        match route(terminal) {
            Pressed::Report(bytes) => {
                state.select(clear);
                bytes
            }
            Pressed::Select(change) => {
                state.select(change);
                Vec::new()
            }
            Pressed::Ignored => Vec::new(),
        }
    }

    /// Lets `route` decide where a turn of the wheel goes and carries that out
    /// before the terminal can change. Returns what to send the program.
    pub fn wheel(&self, route: impl FnOnce(&Terminal) -> Wheeled) -> Vec<u8> {
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_mut() else {
            return Vec::new();
        };
        match route(terminal) {
            Wheeled::Send(bytes) => bytes,
            Wheeled::Scroll(rows) => {
                terminal.scroll_delta(rows);
                state.repaint();
                Vec::new()
            }
        }
    }

    /// Returns the viewport to where output appears, if it was scrolled away.
    pub fn scroll_to_bottom(&self) {
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_mut() else {
            return;
        };
        if terminal.is_at_bottom() {
            return;
        }
        terminal.scroll_to_bottom();
        state.repaint();
    }

    /// The viewport to paint, or `None` without a terminal.
    ///
    /// A replay holds back the previous screen. A program inside synchronized
    /// output (DEC 2026) holds back everything since its frame began.
    pub fn screen(&self) -> Option<Arc<Screen>> {
        let mut state = lock(&self.state);
        state.refresh();
        state.screen.clone()
    }

    fn render_hold(&self) -> Option<HoldId> {
        lock(&self.state).render_hold()
    }

    fn release_render_hold(&self, id: HoldId) {
        let mut state = lock(&self.state);
        if state.render_hold() != Some(id) {
            return;
        }
        if let Some(terminal) = state.terminal.as_mut() {
            terminal.release_render_hold(id.hold);
        }
        state.repaint();
    }

    fn install(&self, terminal: Terminal, highlight: Highlight) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        state.terminal = Some(terminal);
        state.find = None;
        state.highlight = highlight;
        state.installed += 1;
        state.erased += 1;
        state.replaying = false;
        state.screen = None;
        state.publish()
    }

    /// Returns whether nothing is left to keep the session listed.
    fn close(&self) -> bool {
        let mut state = lock(&self.state);
        state.terminal = None;
        state.find = None;
        state.replaying = false;
        state.screen = None;
        state.modes = ReportedModes::default();
        state.repaint();
        state.viewers.is_empty()
    }

    /// Returns whether nothing is left to keep the session listed.
    fn remove_viewer(&self, id: u64) -> bool {
        let mut state = lock(&self.state);
        state.viewers.retain(|viewer| viewer.id != id);
        state.viewers.is_empty() && state.terminal.is_none()
    }

    fn set_presented(&self, id: u64, presented: bool) {
        let mut state = lock(&self.state);
        let replaying = state.replaying;
        // A view stops timing a hold while hidden, so it has to see it again.
        let held = state.render_hold().is_some();
        let Some(viewer) = state.viewers.iter_mut().find(|viewer| viewer.id == id) else {
            return;
        };
        let shown = presented && !viewer.presented;
        viewer.presented = presented;
        if shown && (viewer.snapshot_stale || held) && !replaying {
            viewer.wake();
        }
    }

    fn claim_repaint(&self, id: u64) -> bool {
        let mut state = lock(&self.state);
        // The end of the replay wakes every view again.
        if state.replaying {
            return false;
        }
        let Some(viewer) = state.viewers.iter_mut().find(|viewer| viewer.id == id) else {
            return false;
        };
        viewer.snapshot_stale = !viewer.presented;
        viewer.presented
    }
}

/// A panic while holding a lock is logged by the module runtime; the terminal
/// stays usable.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
pub(crate) mod tests {
    use paseo_ghostty_vt::{CharacterWidths, CursorStyle, Rgb};

    use super::*;

    pub(crate) fn options() -> TerminalOptions {
        TerminalOptions {
            cols: 80,
            rows: 24,
            character_widths: CharacterWidths::Graphemes,
            scrollback_lines: 100,
            palette: Palette::default(),
            cursor_style: CursorStyle::Bar,
            cursor_blink: true,
        }
    }

    pub(crate) fn create(registry: &SessionRegistry, id: &str) {
        registry
            .create(id, options(), Highlight::default())
            .unwrap();
    }

    fn session() -> (Arc<SessionRegistry>, Arc<TerminalSession>) {
        let registry = Arc::<SessionRegistry>::default();
        create(&registry, "a");
        let session = registry.get("a").unwrap();
        (registry, session)
    }

    fn background(screen: Option<Arc<Screen>>) -> Option<Rgb> {
        screen.map(|screen| screen.background)
    }

    #[test]
    fn output_wakes_a_visible_view_once_until_it_listens() {
        let (registry, session) = session();
        let (_viewer, wakeups) = registry.attach("a", true);
        wakeups.try_recv().unwrap();

        session.write(b"one");
        session.write(b"two");

        assert!(wakeups.try_recv().is_ok());
        assert!(wakeups.try_recv().is_err());
    }

    #[test]
    fn hidden_views_stay_asleep_while_the_terminal_keeps_up() {
        let (registry, session) = session();
        let (viewer, wakeups) = registry.attach("a", true);
        wakeups.try_recv().unwrap();
        viewer.set_presented(false);

        session.write(b"later");
        session.clear();
        assert!(session.write(b"\x1b[?2004h").unwrap().bracketed_paste);

        assert!(wakeups.try_recv().is_err());

        viewer.set_presented(true);

        assert!(wakeups.try_recv().is_ok());
        // Caught up, so showing it again has nothing to add.
        viewer.set_presented(false);
        viewer.set_presented(true);
        assert!(wakeups.try_recv().is_err());
    }

    #[test]
    fn showing_an_up_to_date_view_does_not_wake_it() {
        let (registry, _session) = session();
        let (viewer, wakeups) = registry.attach("a", true);
        wakeups.try_recv().unwrap();

        viewer.set_presented(false);
        viewer.set_presented(true);

        assert!(wakeups.try_recv().is_err());
    }

    #[test]
    fn a_replay_replaces_the_terminal_and_shows_it_at_the_end() {
        let (registry, session) = session();
        session.write(b"\x1b[?2004h");
        let (_viewer, wakeups) = registry.attach("a", true);
        let _ = wakeups.try_recv();

        session.replay_begin();
        assert_eq!(session.write(b"replayed"), None);
        assert_eq!(session.write(b"\x1b[?1049h"), None);
        assert!(wakeups.try_recv().is_err());

        let modes = session.replay_end().unwrap();

        assert!(wakeups.try_recv().is_ok());
        assert!(modes.alternate_screen);
        assert!(!modes.bracketed_paste);
    }

    #[test]
    fn moving_the_viewport_during_a_replay_wakes_nobody() {
        let (registry, session) = session();
        let (_viewer, wakeups) = registry.attach("a", true);
        let _ = wakeups.try_recv();
        session.replay_begin();
        session.write("line\r\n".repeat(100).as_bytes());

        session.wheel(|_| Wheeled::Scroll(-3));
        assert!(wakeups.try_recv().is_err());
        session.scroll_to_bottom();
        assert!(wakeups.try_recv().is_err());
    }

    #[test]
    fn views_keep_their_background_until_a_replay_ends() {
        let (_registry, session) = session();
        let themed = |red| Palette {
            background: Rgb { r: red, g: 0, b: 0 },
            ..Palette::default()
        };
        session
            .set_theme(&themed(10), Highlight::default())
            .unwrap();

        session.replay_begin();
        session
            .set_theme(&themed(20), Highlight::default())
            .unwrap();
        session.replay_begin();
        assert_eq!(
            background(session.screen()),
            Some(Rgb { r: 10, g: 0, b: 0 })
        );

        session.replay_end();
        assert_eq!(
            background(session.screen()),
            Some(Rgb { r: 20, g: 0, b: 0 })
        );
    }

    #[test]
    fn releasing_an_unfinished_frame_shows_it_and_wakes_the_views() {
        let (registry, session) = session();
        let first_letter = |session: &TerminalSession| {
            let screen = session.screen().unwrap();
            screen.rows[0].cell(0).unwrap().text.to_string()
        };
        session.write(b"old");
        let (viewer, wakeups) = registry.attach("a", true);
        wakeups.try_recv().unwrap();
        session.write(b"\x1b[?2026h\x1b[Hnew");
        wakeups.try_recv().unwrap();
        assert_eq!(first_letter(&session), "o");

        viewer.release_render_hold(viewer.render_hold().unwrap());

        assert!(wakeups.try_recv().is_ok());
        assert_eq!(viewer.render_hold(), None);
        assert_eq!(first_letter(&session), "n");
    }

    #[test]
    fn showing_a_view_during_a_hold_wakes_it_to_time_the_hold() {
        let (registry, session) = session();
        session.write(b"\x1b[?2026h");
        let (viewer, wakeups) = registry.attach("a", true);
        wakeups.try_recv().unwrap();
        assert!(viewer.claim_repaint());

        viewer.set_presented(false);
        viewer.set_presented(true);

        assert!(wakeups.try_recv().is_ok());
    }

    #[test]
    fn input_modes_are_reported_when_they_change() {
        let (_registry, session) = session();

        let paste = session.write(b"\x1b[?2004h").unwrap();
        assert!(paste.bracketed_paste);
        assert_eq!(session.write(b"\x1b[?2004h text"), None);

        assert!(session.write(b"\x1b[?1049h").unwrap().alternate_screen);
        assert_eq!(session.write(b"\x1b[>5u").unwrap().kitty_keyboard_flags, 5);
        assert!(session.write(b"\x1b[?1004h").unwrap().focus_reporting);
        assert!(session.write(b"\x1b[?1000h").unwrap().mouse_tracking);
        assert_eq!(session.clear(), Some(ReportedModes::default()));
    }

    #[test]
    fn a_sequence_split_between_write_slices_is_still_read() {
        let (_registry, session) = session();
        let mut output = vec![b'a'; WRITE_SLICE - 3];
        output.extend_from_slice(b"\x1b[?2004h");

        assert!(session.write(&output).unwrap().bracketed_paste);
    }

    #[test]
    fn a_view_stays_attached_from_before_create_until_after_destroy() {
        let registry = Arc::<SessionRegistry>::default();
        let (viewer, wakeups) = registry.attach("a", true);
        assert_eq!(viewer.screen(), None);
        wakeups.try_recv().unwrap();

        create(&registry, "a");
        wakeups.try_recv().unwrap();
        assert!(viewer.screen().is_some());

        registry.destroy("a");
        wakeups.try_recv().unwrap();
        assert_eq!(viewer.screen(), None);

        create(&registry, "a");
        assert!(wakeups.try_recv().is_ok());
    }

    #[test]
    fn a_session_is_forgotten_once_it_has_no_terminal_and_no_view() {
        let (registry, _session) = session();
        let (first, _) = registry.attach("a", true);
        let (second, _) = registry.attach("a", false);

        registry.destroy("a");
        drop(first);
        assert_eq!(registry.len(), 1);
        drop(second);
        assert!(registry.is_empty());

        create(&registry, "a");
        registry.destroy("a");
        assert!(registry.is_empty());
    }
}
