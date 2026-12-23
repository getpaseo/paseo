//! Find on one session.
//!
//! A search of a long scrollback takes too long for JS or the UI to wait on, so
//! each one has a thread. It holds the session's lock for one bounded step at a
//! time, moves to a match only once the search has caught up, and reports what
//! it found. Output, scrolling and new queries all just tell it to look again.
//!
//! A replay or a change of grid size rebuilds what is searched, and Ghostty
//! loses or moves the current match. The search then starts over and steps back
//! to the match last reported, counting from the oldest.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, MutexGuard};
use std::time::Duration;

use paseo_ghostty_vt::{Error, MatchSpan, SearchResults, Terminal};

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

impl Move {
    fn take(self, terminal: &mut Terminal) {
        match self {
            Move::Older => terminal.search().select_older(),
            Move::Newer => terminal.search().select_newer(),
        }
    }
}

/// Whether the current match is still the one last reported.
#[derive(Clone, Copy)]
enum Place {
    Kept,
    /// The search started over.
    Lost,
    /// This many more of these steps lead back to it.
    Returning(Move, usize),
    /// Back on it, which views have yet to be shown.
    Returned,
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
    place: Place,
}

impl Find {
    pub(super) fn look_again(&mut self) {
        self.stale = true;
        self.wake.notify_one();
    }

    /// Takes one step back to the match last reported, if the search has lost
    /// it. Returns whether it did anything.
    fn step_back(&mut self, terminal: &mut Terminal) -> bool {
        // A query not yet reported on has no match to go back to.
        if self.unanswered {
            self.place = Place::Kept;
        }
        let (step, left) = match self.place {
            Place::Kept | Place::Returned => return false,
            Place::Returning(step, left) => (step, left),
            Place::Lost => {
                let total = terminal.search().results().total;
                let at = self.reported.as_ref().and_then(|report| report.current);
                let Some(way) = at.and_then(|at| way_to(at, total)) else {
                    self.place = Place::Kept;
                    return false;
                };
                way
            }
        };
        step.take(terminal);
        if left > 1 {
            self.place = Place::Returning(step, left - 1);
        } else {
            self.place = Place::Returned;
            // What the user has selected since is left alone.
            if !terminal.selection().is_active() {
                terminal.search().select_text();
            }
        }
        true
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
            place: Place::Kept,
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

            // The rest of the scrollback, then the way back to a lost match,
            // letting others in between steps. The lock is kept from the last
            // step to the report, so that the query reported on is the one that
            // was searched to the end.
            let mut state = loop {
                let mut state = lock(&self.state);
                let Some((terminal, find)) = state.search(wake) else {
                    return;
                };
                if !terminal.search().advance() && !find.step_back(terminal) {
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
    /// Starts the search over, after a change that rebuilt or reflowed what it
    /// was searching.
    pub(super) fn restart_find(&mut self) {
        let Some((terminal, find)) = self.terminal.as_mut().zip(self.find.as_mut()) else {
            return;
        };
        // Ghostty keeps the matches of a query set again, so it is cleared first.
        for query in ["", find.query.as_str()] {
            terminal
                .search()
                .set_query(query)
                .expect("the query searched before");
        }
        find.place = Place::Lost;
    }

    /// The terminal and the search that `wake` belongs to, while both last.
    fn search(&mut self, wake: &Arc<Condvar>) -> Option<(&mut Terminal, &mut Find)> {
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
        let returned = matches!(find.place, Place::Returned);
        if returned {
            find.place = Place::Kept;
        }
        let stepped = !find.moves.is_empty();
        if stepped {
            for step in find.moves.drain(..) {
                step.take(terminal);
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
        if stepped || returned || news {
            self.wake_viewers();
        }
        true
    }
}

/// The steps from no current match to the one `at` places after the oldest, or
/// to the newest if there are no longer that many. Ghostty only steps, so this
/// takes the shorter way round.
fn way_to(at: usize, total: usize) -> Option<(Move, usize)> {
    let at = at.min(total.checked_sub(1)?);
    let (from_oldest, from_newest) = (at + 1, total - at);
    Some(if from_oldest < from_newest {
        (Move::Newer, from_oldest)
    } else {
        (Move::Older, from_newest)
    })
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
