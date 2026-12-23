use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use paseo_ghostty_vt::TerminalOptions;

use super::*;
use crate::screen::{Highlight, Match, Screen};
use crate::session::tests::{create, options};
use crate::session::SessionRegistry;

/// Long enough for a loaded machine; a search that is silent this long is stuck.
const PATIENCE: Duration = Duration::from_secs(10);

/// An 80 by 24 session with 100 lines of scrollback, and what its searches say.
struct Finding {
    registry: Arc<SessionRegistry>,
    session: Arc<TerminalSession>,
    /// `None` once no further search is to be started.
    sender: Option<mpsc::Sender<FindReport>>,
    reports: Receiver<FindReport>,
}

/// A search's thread waits for more to do, so it has to be told to stop, also
/// by a test that fails.
impl Drop for Finding {
    fn drop(&mut self) {
        self.session.end_find();
    }
}

impl Finding {
    fn new(output: &str) -> Self {
        let registry = Arc::<SessionRegistry>::default();
        create(&registry, "a");
        let session = registry.get("a").unwrap();
        session.write(output.as_bytes());
        let (sender, reports) = mpsc::channel();
        Finding {
            registry,
            session,
            sender: Some(sender),
            reports,
        }
    }

    /// The same fixture searching `session` instead.
    fn over(mut self, session: Arc<TerminalSession>) -> Self {
        self.session = session;
        self
    }

    fn find(&self, query: &str, step: FindStep) {
        let sender = self.sender.clone().expect("a fixture that still searches");
        self.session
            .find(query, step, move |report| {
                let _ = sender.send(report);
            })
            .expect("a search");
    }

    /// The reports left once the search is over. The channel closes when no
    /// search holds a sender, so nothing can follow them.
    fn remaining(&mut self) -> Vec<FindReport> {
        self.sender = None;
        let mut reports = Vec::new();
        loop {
            match self.reports.recv_timeout(PATIENCE) {
                Ok(report) => reports.push(report),
                Err(RecvTimeoutError::Disconnected) => return reports,
                Err(RecvTimeoutError::Timeout) => panic!("the search is still on"),
            }
        }
    }

    /// The next report that satisfies `wanted`.
    fn report(&self, wanted: impl Fn(&FindReport) -> bool) -> FindReport {
        let deadline = Instant::now() + PATIENCE;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let report = self.reports.recv_timeout(left).expect("a report");
            if wanted(&report) {
                return report;
            }
        }
    }

    /// The report once `current` of `total` matches is the current one.
    fn at(&self, current: usize, total: usize) -> FindReport {
        self.report(|report| report.current == Some(current) && report.total == total)
    }

    fn screen(&self) -> Arc<Screen> {
        self.session.screen().expect("a terminal")
    }
}

fn line(screen: &Screen, line: usize) -> String {
    screen.rows[line]
        .cells()
        .map(|cell| if cell.text.is_empty() { " " } else { cell.text })
        .collect::<String>()
        .trim_end()
        .to_string()
}

/// Each highlight as the text under it, its line, and whether it is current.
fn highlighted(screen: &Screen) -> Vec<(usize, String, bool)> {
    screen
        .matches
        .iter()
        .map(
            |Match {
                 line,
                 columns,
                 current,
             }| {
                let text = screen.rows[*line]
                    .cells()
                    .filter(|cell| columns.contains(&cell.column))
                    .map(|cell| cell.text)
                    .collect();
                (*line, text, *current)
            },
        )
        .collect()
}

fn numbered(count: usize) -> String {
    (0..count).map(|line| format!("line {line}\r\n")).collect()
}

#[test]
fn matches_in_the_scrollback_are_counted_and_walked_both_ways() {
    let finding = Finding::new(&format!("a needle\r\n{}a Needle", numbered(60)));

    finding.find("needle", FindStep::Current);
    let newest = finding.at(1, 2);
    assert_eq!(newest.query, "needle");
    let shown = newest.shown.expect("the newest match in view");
    assert_eq!(shown.end_column, 8);
    assert_eq!((newest.columns, newest.rows), (80, 24));

    finding.find("needle", FindStep::Previous);
    let oldest = finding.at(0, 2);
    let row = usize::from(oldest.shown.expect("scrolled into view").row);
    let screen = finding.screen();
    assert_eq!(line(&screen, row), "a needle");
    assert_eq!(highlighted(&screen), [(row, "needle".to_string(), true)]);
    assert_eq!(finding.session.selected_text().as_deref(), Some("needle"));

    // Both ways wrap around.
    finding.find("needle", FindStep::Previous);
    finding.at(1, 2);
    finding.find("needle", FindStep::Next);
    finding.at(0, 2);
    finding.find("needle", FindStep::Next);
    finding.at(1, 2);
    assert_eq!(finding.session.selected_text().as_deref(), Some("Needle"));
}

#[test]
fn a_match_far_back_in_a_long_scrollback_is_found() {
    let finding = Finding::new("");
    let long = TerminalOptions {
        scrollback_lines: 10_000,
        ..options()
    };
    finding
        .registry
        .create("a", long, Highlight::default())
        .unwrap();
    finding
        .session
        .write(format!("needle\r\n{}needle", numbered(5_000)).as_bytes());

    finding.find("needle", FindStep::Current);

    finding.at(1, 2);
}

#[test]
fn output_does_not_move_a_match_the_user_is_looking_at() {
    let finding = Finding::new(&format!("{}needle", numbered(30)));
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);
    let before = finding.screen();

    // At the bottom, where output would otherwise carry the match away.
    finding.session.write(b"\r\nmore\r\nand a needle");
    finding.report(|report| report.total == 2);

    let after = finding.screen();
    assert_eq!(line(&after, 0), line(&before, 0));
    assert_eq!(line(&after, 23), "needle");
    assert_eq!(highlighted(&after), [(23, "needle".to_string(), true)]);
}

#[test]
fn output_follows_again_while_nothing_matches() {
    let finding = Finding::new(&numbered(30));
    finding.find("needle", FindStep::Current);
    finding.report(|report| report.total == 0);

    finding.session.write(b"last");

    assert_eq!(line(&finding.screen(), 23), "last");
}

#[test]
fn only_the_latest_query_is_reported_in_the_end() {
    let mut finding = Finding::new("needle hay needle");
    for query in ["n", "ne", "needle", "h", "hay"] {
        finding.find(query, FindStep::Current);
    }

    finding.report(|report| report.query == "hay" && report.total == 1);
    assert_eq!(
        highlighted(&finding.screen()),
        [(0, "hay".to_string(), true)]
    );
    finding.session.end_find();
    assert_eq!(finding.remaining(), []);
}

#[test]
fn a_query_typed_again_before_the_search_answers_is_still_answered() {
    let finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    // A replay keeps the search from looking while the query changes and back.
    finding.session.replay_begin();
    finding.find("need", FindStep::Current);
    finding.find("needle", FindStep::Current);
    finding.session.write(b"needle");
    finding.session.replay_end();

    finding.report(|report| report.query == "needle" && report.total == 1);
}

/// Rewrites the cursor's line until dropped.
struct Writer {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Writer {
    fn start(session: Arc<TerminalSession>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let thread = std::thread::spawn({
            let stop = stop.clone();
            move || {
                while !stop.load(Ordering::Relaxed) {
                    session.write("\rhay".repeat(200).as_bytes());
                }
            }
        });
        Writer {
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            thread.join().expect("the writer");
        }
    }
}

#[test]
fn output_that_never_stops_does_not_starve_the_search() {
    let finding = Finding::new("needle\r\nneedle\r\n");
    let _writer = Writer::start(finding.session.clone());

    finding.find("needle", FindStep::Current);
    finding.at(1, 2);
    // Only a step can move off the newest match.
    finding.find("needle", FindStep::Previous);
    finding.at(0, 2);
}

/// Drops the fixture and waits for every find thread to let go of the session.
fn released(finding: Finding) {
    let session = Arc::downgrade(&finding.session);
    drop(finding);
    let deadline = Instant::now() + PATIENCE;
    while session.upgrade().is_some() {
        assert!(
            Instant::now() < deadline,
            "the find thread is still running"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn ending_a_search_removes_its_highlights_and_its_thread() {
    let mut finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.session.end_find();

    assert_eq!(finding.screen().matches, []);
    finding.session.write(b" needle");
    assert_eq!(finding.remaining(), []);
    // What was selected stays, as it does in the other terminals.
    assert_eq!(finding.session.selected_text().as_deref(), Some("needle"));
    released(finding);
}

#[test]
fn destroying_a_session_ends_its_search() {
    let mut finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.registry.destroy("a");

    assert_eq!(finding.remaining(), []);
    released(finding);
}

#[test]
fn a_replay_is_searched_once_it_ends() {
    let finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.session.replay_begin();
    // Wakes the search while the screen is still being rebuilt.
    finding.find("needle", FindStep::Current);
    finding.session.write(b"needle needle needle");
    finding.session.replay_end();

    // The next report there is, so nothing was said of the half built screen.
    let next = finding.report(|_| true);
    assert_eq!(next.total, 3);
}

/// Rebuilds the screen from `output`, as returning to a terminal does.
fn replay(session: &TerminalSession, output: &str) {
    session.replay_begin();
    session.write(output.as_bytes());
    session.replay_end();
}

const THREE_NEEDLES: &str = "needle\r\nneedle\r\nneedle";

#[test]
fn a_replay_keeps_the_current_match() {
    let finding = Finding::new(THREE_NEEDLES);
    finding.find("needle", FindStep::Current);
    finding.at(2, 3);
    finding.find("needle", FindStep::Previous);
    finding.at(1, 3);

    replay(&finding.session, THREE_NEEDLES);
    finding.find("needle", FindStep::Previous);

    // The next report there is: the replay moved nothing, so said nothing.
    let next = finding.report(|_| true);
    assert_eq!((next.current, next.total), (Some(0), 3));
}

#[test]
fn a_replay_with_newer_output_keeps_the_match_the_user_was_on() {
    let finding = Finding::new("");
    let long = TerminalOptions {
        scrollback_lines: 10_000,
        ..options()
    };
    finding
        .registry
        .create("long", long, Highlight::default())
        .unwrap();
    let session = finding.registry.get("long").unwrap();
    let output = format!("needle\r\n{}needle\r\nneedle\r\nneedle", numbered(5_000));
    session.write(output.as_bytes());
    let finding = finding.over(session);
    finding.find("needle", FindStep::Current);
    finding.at(3, 4);
    finding.find("needle", FindStep::Previous);
    finding.at(2, 4);

    replay(&finding.session, &format!("{output}\r\nneedle"));

    let next = finding.report(|_| true);
    assert_eq!((next.current, next.total), (Some(2), 5));
    assert_eq!(finding.session.selected_text().as_deref(), Some("needle"));
}

#[test]
fn a_resize_keeps_the_current_match() {
    let finding = Finding::new(THREE_NEEDLES);
    finding.find("needle", FindStep::Current);
    finding.at(2, 3);
    finding.find("needle", FindStep::Previous);
    finding.at(1, 3);

    finding.session.resize(60, 20).unwrap();

    let next = finding.report(|report| report.columns == 60);
    assert_eq!((next.current, next.total), (Some(1), 3));
}

#[test]
fn a_replay_keeps_a_match_far_from_both_ends() {
    let output = ["needle"; 9].join("\r\n");
    let finding = Finding::new(&output);
    finding.find("needle", FindStep::Current);
    finding.at(8, 9);
    for current in (5..8).rev() {
        finding.find("needle", FindStep::Previous);
        finding.at(current, 9);
    }

    replay(&finding.session, &output);
    finding.find("needle", FindStep::Next);

    let next = finding.report(|_| true);
    assert_eq!((next.current, next.total), (Some(6), 9));
}

#[test]
fn a_rebuild_before_a_new_query_is_answered_takes_its_newest_match() {
    let finding = Finding::new(THREE_NEEDLES);
    finding.find("needle", FindStep::Current);
    finding.at(2, 3);
    finding.find("needle", FindStep::Previous);
    finding.at(1, 3);

    // Nothing looks during a replay, so the new query is rebuilt unanswered.
    finding.session.replay_begin();
    finding.find("need", FindStep::Current);
    finding.session.write(THREE_NEEDLES.as_bytes());
    finding.session.replay_end();

    let next = finding.report(|report| report.query == "need");
    assert_eq!((next.current, next.total), (Some(2), 3));
}
