//! Terminals by session id, and who is looking at each. No UI framework here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use async_channel::{Receiver, Sender};
use paseo_ghostty_vt::{Error, MouseTracking, Palette, Rgb, Terminal, TerminalOptions};

/// The most output parsed under one lock, so that a large write never holds up
/// a view for long.
const WRITE_SLICE: usize = 64 * 1024;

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
    ) -> Result<Option<ReportedModes>, Error> {
        let terminal = Terminal::new(options)?;
        let mut sessions = lock(&self.sessions);
        let session = sessions.entry(id.to_string()).or_default();
        Ok(session.install(terminal))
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
            stale: true,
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
    pub fn session(&self) -> &TerminalSession {
        &self.session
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

    /// Whether the view was hidden when the terminal last changed.
    #[cfg(test)]
    pub fn snapshot_stale(&self) -> bool {
        lock(&self.session.state)
            .viewers
            .iter()
            .any(|viewer| viewer.id == self.id && viewer.stale)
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
    replay: Option<Replay>,
    modes: ReportedModes,
    viewers: Vec<ViewerSlot>,
}

/// A replay that is rebuilding the terminal.
#[derive(Clone, Copy)]
struct Replay {
    /// What views keep painting until it ends.
    background: Option<Rgb>,
}

struct ViewerSlot {
    id: u64,
    presented: bool,
    /// The view has a change to paint once it is shown.
    stale: bool,
    wake: Sender<()>,
}

impl ViewerSlot {
    /// Wakes the view if the user can see it, or remembers that it missed a
    /// change.
    fn wake(&mut self) {
        self.stale = !self.presented;
        if self.presented {
            // Full means a wakeup is already on its way.
            let _ = self.wake.try_send(());
        }
    }
}

impl State {
    fn repaint(&mut self) {
        self.viewers.iter_mut().for_each(ViewerSlot::wake);
    }

    fn live_background(&mut self) -> Option<Rgb> {
        let frame = self.terminal.as_mut()?.frame().ok()?;
        Some(frame.colors().background)
    }

    /// Shows a change, unless a replay is still building it up. Returns the
    /// input modes if the change moved them.
    fn publish(&mut self) -> Option<ReportedModes> {
        if self.replay.is_some() {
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
            lock(&self.state).terminal.as_mut()?.write(slice);
        }
        lock(&self.state).publish()
    }

    /// Resets the terminal and holds repaints until [`Self::replay_end`].
    pub fn replay_begin(&self) {
        let mut state = lock(&self.state);
        if state.replay.is_none() {
            let background = state.live_background();
            state.replay = Some(Replay { background });
        }
        if let Some(terminal) = state.terminal.as_mut() {
            terminal.reset();
        }
    }

    pub fn replay_end(&self) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        state.replay = None;
        state.publish()
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<Option<ReportedModes>, Error> {
        self.change(|terminal| terminal.resize(cols, rows))
    }

    pub fn set_palette(&self, palette: &Palette) -> Result<Option<ReportedModes>, Error> {
        self.change(|terminal| terminal.set_palette(palette))
    }

    pub fn clear(&self) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        state.terminal.as_mut()?.reset();
        state.publish()
    }

    /// The color behind the text, or `None` without a terminal.
    pub fn background(&self) -> Option<Rgb> {
        let mut state = lock(&self.state);
        match state.replay {
            Some(replay) => replay.background,
            None => state.live_background(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_terminal<T>(&self, read: impl FnOnce(&Terminal) -> T) -> Option<T> {
        lock(&self.state).terminal.as_ref().map(read)
    }

    fn change(
        &self,
        change: impl FnOnce(&mut Terminal) -> Result<(), Error>,
    ) -> Result<Option<ReportedModes>, Error> {
        let mut state = lock(&self.state);
        let Some(terminal) = state.terminal.as_mut() else {
            return Ok(None);
        };
        change(terminal)?;
        Ok(state.publish())
    }

    fn install(&self, terminal: Terminal) -> Option<ReportedModes> {
        let mut state = lock(&self.state);
        state.terminal = Some(terminal);
        state.replay = None;
        state.publish()
    }

    /// Returns whether nothing is left to keep the session listed.
    fn close(&self) -> bool {
        let mut state = lock(&self.state);
        state.terminal = None;
        state.replay = None;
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
        let replaying = state.replay.is_some();
        let Some(viewer) = state.viewers.iter_mut().find(|viewer| viewer.id == id) else {
            return;
        };
        viewer.presented = presented;
        if presented && viewer.stale && !replaying {
            viewer.wake();
        }
    }

    fn claim_repaint(&self, id: u64) -> bool {
        let mut state = lock(&self.state);
        // The end of the replay wakes every view again.
        if state.replay.is_some() {
            return false;
        }
        let Some(viewer) = state.viewers.iter_mut().find(|viewer| viewer.id == id) else {
            return false;
        };
        viewer.stale = !viewer.presented;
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
    use paseo_ghostty_vt::CharacterWidths;

    use super::*;

    pub(crate) fn options() -> TerminalOptions {
        TerminalOptions {
            cols: 80,
            rows: 24,
            character_widths: CharacterWidths::Graphemes,
            scrollback_lines: 100,
            palette: Palette::default(),
        }
    }

    fn session() -> (Arc<SessionRegistry>, Arc<TerminalSession>) {
        let registry = Arc::<SessionRegistry>::default();
        registry.create("a", options()).unwrap();
        let session = registry.get("a").unwrap();
        (registry, session)
    }

    fn title(session: &TerminalSession) -> String {
        session.with_terminal(Terminal::title).unwrap()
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

        session.write(b"\x1b]2;later\x07");
        session.clear();

        assert!(wakeups.try_recv().is_err());
        assert!(viewer.snapshot_stale());
        session.write(b"\x1b]2;latest\x07");
        assert_eq!(title(&session), "latest");

        viewer.set_presented(true);

        assert!(wakeups.try_recv().is_ok());
        assert!(!viewer.snapshot_stale());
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
        session.write(b"\x1b]2;before\x07\x1b[?2004h");
        let (_viewer, wakeups) = registry.attach("a", true);
        let _ = wakeups.try_recv();

        session.replay_begin();
        assert_eq!(session.write(b"\x1b]2;replayed\x07"), None);
        assert_eq!(session.write(b"\x1b[?1049h"), None);
        assert!(wakeups.try_recv().is_err());

        let modes = session.replay_end().unwrap();

        assert!(wakeups.try_recv().is_ok());
        assert_eq!(title(&session), "replayed");
        assert!(modes.alternate_screen);
        assert!(!modes.bracketed_paste);
    }

    #[test]
    fn views_keep_their_background_until_a_replay_ends() {
        let (_registry, session) = session();
        let themed = |red| Palette {
            background: Rgb { r: red, g: 0, b: 0 },
            ..Palette::default()
        };
        session.set_palette(&themed(10)).unwrap();

        session.replay_begin();
        session.set_palette(&themed(20)).unwrap();
        session.replay_begin();
        assert_eq!(session.background(), Some(Rgb { r: 10, g: 0, b: 0 }));

        session.replay_end();
        assert_eq!(session.background(), Some(Rgb { r: 20, g: 0, b: 0 }));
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
        assert_eq!(viewer.session().background(), None);

        registry.create("a", options()).unwrap();
        wakeups.try_recv().unwrap();
        assert!(viewer.session().background().is_some());

        registry.destroy("a");
        wakeups.try_recv().unwrap();
        assert_eq!(viewer.session().background(), None);

        registry.create("a", options()).unwrap();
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

        registry.create("a", options()).unwrap();
        registry.destroy("a");
        assert!(registry.is_empty());
    }
}
