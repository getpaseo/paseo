//! # paseo-vim
//!
//! A GUI-free modal-editing state machine over an abstract [`VimBuffer`],
//! vendored from `frankmd-vim` (`akitaonrails/FrankMDFast`, commit
//! `f5c736f87af1930264a77e401eef3fa2989af4af`, MIT License — Copyright (c) 2026
//! Fabio Akita and the FrankMD contributors; see `LICENSE`).
//!
//! Zero GPUI dependency so the engine transfers directly to future native
//! surfaces. Scope matches Paseo's web `@replit/codemirror-vim` usage:
//! normal/insert/visual(char,line,block)/replace modes, counts, operators
//! `d c y > < g~ gu gU` × motions/text objects, registers, `.` repeat,
//! `u`/`Ctrl-R`, `/ ? n N * #`, marks, `:s`, and Ex commands (`:w`, `:write`,
//! `:wq`, `:x`, `:<n>`, `:noh`).

pub mod buffer;
pub mod ex;
pub mod keymap;
pub mod state;

mod cmdline;
mod motion;
mod operator;
mod parse;
mod region;
mod register;
mod search;
mod text;
mod textobj;

pub use buffer::VimBuffer;
pub use ex::{AppCommand, ExCall};
pub use state::{Mode, Outcome, VimState};

/// Clamps a UTF-8 byte offset to a valid Normal-mode caret position (on a char,
/// never on `\n` of a non-empty line).
pub fn clamp_normal_offset(text: &str, pos: usize) -> usize {
    text::clamp_normal(text, pos)
}
