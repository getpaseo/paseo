//! Find on one session.
//!
//! A search of a long scrollback takes too long for JS or the UI to wait on, so
//! each one has a thread. It holds the session's lock for one bounded step at a
//! time, moves to a match only once the search has caught up, and reports what
//! it found. Output, scrolling and new queries all just tell it to look again.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, MutexGuard};
use std::time::Duration;

use paseo_ghostty_vt::{Error, MatchSpan, SearchResults};

use super::{lock, State, TerminalSession};

/// The shortest time between two looks at new output, however fast it arrives.
const REFRESH_INTERVAL: Duration = Duration::from_millis(50);

/// Where to take the current match.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FindStep {
    /// Where it is, or the newest match of a new query.
    Current,
    /// One match down, towards newer output, wrapping around.
    Next,
    /// One match up, into the scrollback, wrapping around.
    Previous,
}

/// What a search has found so far.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FindReport {
    pub query: String,
    pub total: usize,
    /// The current match, counting from the oldest.
    pub current: Option<usize>,
    /// Where the current match is, if it is in view.
    pub shown: Option<ShownMatch>,
    pub columns: u16,
    pub rows: u16,
}

/// The top right corner of a match in the viewport, in cells.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ShownMatch {
    pub row: u16,
    /// The column after its rightmost cell.
    pub end_column: u16,
}

#[derive(Clone, Copy)]
enum Move {
    Older,
    Newer,
}

type Report = Box<dyn Fn(FindReport) + Send>;

pub(super) struct Find {
    query: String,
    /// Navigation asked for and not yet carried out.
    moves: VecDeque<Move>,
    /// The terminal has changed since the thread last looked.
    stale: bool,
    /// Wakes the thread. It also tells this search's thread from a later one.
    wake: Arc<Condvar>,
    report: Report,
    reported: Option<FindReport>,
    /// The query has changed and has not been reported on. It is reported even
    /// if what there is matches an earlier report.
    unanswered: bool,
}

impl Find {
    pub(super) fn look_again(&mut self) {
        self.stale = true;
        self.wake.notify_one();
    }

    /// Whether output should leave the rows in view where they are: there is
    /// something here that the user is looking at.
    pub(super) fn holds_view(&self) -> bool {
        self.reported
            .as_ref()
            .is_some_and(|report| report.total > 0)
    }
}

/// However a search ends, its thread hears of it.
impl Drop for Find {
    fn drop(&mut self) {
        self.wake.notify_one();
    }
}

impl TerminalSession {
    /// Searches for `query`, which is not empty, and keeps searching new output
    /// until [`Self::end_find`]. `report` hears every change to what there is.
    pub fn find(
        self: &Arc<Self>,
        query: &str,
        step: FindStep,
        report: impl Fn(FindReport) + Send + 'static,
    ) -> Result<(), Error> {
        let mut state = lock(&self.state);
        let State { terminal, find, .. } = &mut *state;
        let Some(terminal) = terminal.as_mut() else {
            return Ok(());
        };
        let changed = find.as_ref().is_none_or(|find| find.query != query);
        if changed {
            terminal.search().set_query(query)?;
        }
        let new_thread = find.is_none();
        let find = find.get_or_insert_with(|| Find {
            query: String::new(),
            moves: VecDeque::new(),
            stale: false,
            wake: Arc::default(),
            report: Box::new(|_| {}),
            reported: None,
            unanswered: true,
        });
        find.report = Box::new(report);
        if changed {
            find.query = query.to_owned();
            find.moves = VecDeque::from([Move::Older]);
            find.unanswered = true;
        } else {
            match step {
                FindStep::Current => {}
                FindStep::Next => find.moves.push_back(Move::Newer),
                FindStep::Previous => find.moves.push_back(Move::Older),
            }
        }
        find.look_again();
        let wake = find.wake.clone();
        // What is in view is highlighted without waiting for the rest.
        state.wake_viewers();
        drop(state);
        if new_thread {
            let session = self.clone();
            std::thread::Builder::new()
                .name("ghostty-find".into())
                .spawn(move || session.search_until_ended(&wake))
                .expect("spawning the find thread");
        }
        Ok(())
    }

    /// Forgets the query and its matches. What is selected stays.
    pub fn end_find(&self) {
        let mut state = lock(&self.state);
        if state.find.take().is_none() {
            return;
        }
        if let Some(terminal) = state.terminal.as_mut() {
            terminal
                .search()
                .set_query("")
                .expect("clearing the search");
        }
        state.wake_viewers();
    }

    fn search_until_ended(&self, wake: &Arc<Condvar>) {
        loop {
            let Some(mut state) = self.wait_for_work(wake) else {
                return;
            };
            let Some((terminal, find)) = state.search(wake) else {
                return;
            };
            find.stale = false;
            terminal.search().results();
            drop(state);

            // The rest of the scrollback, letting others in between steps. The
            // lock is kept from the last step to the report, so that the query
            // reported on is the one that was searched to the end.
            let mut state = loop {
                let mut state = lock(&self.state);
                let Some((terminal, _)) = state.search(wake) else {
                    return;
                };
                if !terminal.search().advance() {
                    break state;
                }
                drop(state);
                std::thread::yield_now();
            };
            if !state.publish_find(wake) {
                return;
            }
            // Output that keeps coming is looked at once per interval. A new
            // query or a step does not wait.
            let waited = wake.wait_timeout_while(state, REFRESH_INTERVAL, |state| {
                state
                    .search(wake)
                    .is_some_and(|(_, find)| find.moves.is_empty())
            });
            drop(waited);
        }
    }

    /// The state once the terminal has changed, or `None` once the search is
    /// over.
    fn wait_for_work(&self, wake: &Arc<Condvar>) -> Option<MutexGuard<'_, State>> {
        let mut state = wake
            .wait_while(lock(&self.state), |state| {
                // A replay is not shown until it ends, so is not searched either.
                let replaying = state.replaying;
                state
                    .search(wake)
                    .is_some_and(|(_, find)| replaying || !find.stale)
            })
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let over = state.search(wake).is_none();
        (!over).then_some(state)
    }
}

impl State {
    /// The terminal and the search that `wake` belongs to, while both last.
    fn search(
        &mut self,
        wake: &Arc<Condvar>,
    ) -> Option<(&mut paseo_ghostty_vt::Terminal, &mut Find)> {
        let find = self
            .find
            .as_mut()
            .filter(|find| Arc::ptr_eq(&find.wake, wake))?;
        Some((self.terminal.as_mut()?, find))
    }

    /// Carries out the navigation asked for and reports what there is now.
    /// Returns whether the search is still on.
    fn publish_find(&mut self, wake: &Arc<Condvar>) -> bool {
        let replaying = self.replaying;
        let Some((terminal, find)) = self.search(wake) else {
            return false;
        };
        if replaying {
            find.stale = true;
            return true;
        }
        let moved = !find.moves.is_empty();
        if moved {
            for step in find.moves.drain(..) {
                match step {
                    Move::Older => terminal.search().select_older(),
                    Move::Newer => terminal.search().select_newer(),
                }
            }
            terminal.search().select_text();
        }
        let results = terminal.search().results();
        let report = describe(&find.query, &results, terminal.cols(), terminal.rows());
        let news = std::mem::take(&mut find.unanswered) || find.reported.as_ref() != Some(&report);
        if news {
            (find.report)(report.clone());
            find.reported = Some(report);
        }
        if moved || news {
            self.wake_viewers();
        }
        true
    }
}

fn describe(query: &str, results: &SearchResults, columns: u16, rows: u16) -> FindReport {
    let current = results
        .selected
        .map(|from_newest| results.total.saturating_sub(from_newest + 1));
    let spans: Vec<&MatchSpan> = results
        .viewport
        .iter()
        .filter(|span| span.selected)
        .collect();
    let shown = spans.iter().map(|span| span.row).min().and_then(|row| {
        let end = spans.iter().map(|span| span.end_column + 1).max()?;
        Some(ShownMatch {
            row,
            end_column: end.min(columns),
        })
    });
    FindReport {
        query: query.to_owned(),
        total: results.total,
        current,
        shown,
        columns,
        rows,
    }
}

#[cfg(test)]
mod tests;
