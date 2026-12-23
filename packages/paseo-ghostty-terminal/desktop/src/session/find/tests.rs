use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Arc;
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
    sender: mpsc::Sender<FindReport>,
    reports: Receiver<FindReport>,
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
            sender,
            reports,
        }
    }

    fn find(&self, query: &str, step: FindStep) {
        let sender = self.sender.clone();
        self.session.find(query, step, move |report| {
            let _ = sender.send(report);
        });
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
    let finding = Finding::new("needle hay needle");
    for query in ["n", "ne", "needle", "h", "hay"] {
        finding.find(query, FindStep::Current);
    }

    finding.report(|report| report.query == "hay" && report.total == 1);
    assert_eq!(
        finding.reports.recv_timeout(Duration::from_millis(200)),
        Err(RecvTimeoutError::Timeout)
    );
    assert_eq!(
        highlighted(&finding.screen()),
        [(0, "hay".to_string(), true)]
    );
}

#[test]
fn output_that_never_stops_does_not_starve_the_search() {
    let finding = Finding::new("needle\r\n");
    let stop = Arc::new(AtomicBool::new(false));
    let writer = std::thread::spawn({
        let session = finding.session.clone();
        let stop = stop.clone();
        move || {
            while !stop.load(Ordering::Relaxed) {
                session.write("hay needle\r\n".repeat(200).as_bytes());
            }
        }
    });

    finding.find("needle", FindStep::Current);
    finding.report(|report| report.total > 0);
    finding.find("needle", FindStep::Previous);
    finding.report(|report| report.total > 0);
    stop.store(true, Ordering::Relaxed);
    writer.join().unwrap();
}

/// Waits for the find thread to let go of the session.
fn only_owners(session: &Arc<TerminalSession>, owners: usize) {
    let deadline = Instant::now() + PATIENCE;
    while Arc::strong_count(session) > owners {
        assert!(
            Instant::now() < deadline,
            "the find thread is still running"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn ending_a_search_removes_its_highlights_and_its_thread() {
    let finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.session.end_find();

    assert_eq!(finding.screen().matches, []);
    // The registry and this test.
    only_owners(&finding.session, 2);
    finding.session.write(b" needle");
    assert_eq!(finding.reports.try_recv().ok(), None);
    // What was selected stays, as it does in the other terminals.
    assert_eq!(finding.session.selected_text().as_deref(), Some("needle"));
}

#[test]
fn destroying_a_session_ends_its_search() {
    let finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.registry.destroy("a");

    only_owners(&finding.session, 1);
}

#[test]
fn a_replay_is_searched_once_it_ends() {
    let finding = Finding::new("needle");
    finding.find("needle", FindStep::Current);
    finding.at(0, 1);

    finding.session.replay_begin();
    finding.session.write(b"needle needle needle");
    assert_eq!(
        finding.reports.recv_timeout(Duration::from_millis(200)),
        Err(RecvTimeoutError::Timeout)
    );
    finding.session.replay_end();

    finding.report(|report| report.total == 3);
}
