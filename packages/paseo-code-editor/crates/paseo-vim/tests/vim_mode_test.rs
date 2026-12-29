//! Engine contract tests for Ex commands, mode transitions, key notation, and
//! Visual-Block clamping on externally shrunken buffers.
#![allow(clippy::unwrap_used)]

mod common;

use common::{FakeBuffer, feed_str};
use paseo_vim::ex::{self, EX_COMMANDS, ExCall};
use paseo_vim::keymap::Key;
use paseo_vim::{AppCommand, Mode, Outcome, VimState};
use std::collections::HashSet;

#[test]
fn defines_host_ex_commands_with_unique_names_and_prefixes() {
    let names: HashSet<&str> = EX_COMMANDS.iter().map(|c| c.name).collect();
    assert_eq!(names.len(), EX_COMMANDS.len());
    let prefixes: HashSet<&str> = EX_COMMANDS.iter().map(|c| c.prefix).collect();
    assert_eq!(prefixes.len(), EX_COMMANDS.len());
    assert!(!names.contains("nohlsearch"));

    for c in EX_COMMANDS {
        assert!(
            c.name.starts_with(c.prefix),
            "{} prefix {}",
            c.name,
            c.prefix
        );
    }

    let cmd = |l: &str| ex::parse(l).map(|c| c.command);
    assert_eq!(cmd("w"), Some(AppCommand::Save));
    assert_eq!(cmd("wri"), Some(AppCommand::Save));
    assert_eq!(cmd("write"), Some(AppCommand::Save));
    assert_eq!(cmd("wq"), Some(AppCommand::SaveAndClose));
    assert_eq!(cmd("x"), Some(AppCommand::SaveAndClose));
    assert_eq!(cmd("xit"), Some(AppCommand::SaveAndClose));
    assert_eq!(cmd("noh"), None);
    assert_eq!(cmd("nohlsearch"), None);
    assert_eq!(cmd("s/a/b/"), None);
    assert_eq!(cmd("12"), None);
    assert_eq!(cmd("writex"), None);
}

#[test]
fn ex_write_emits_host_command_without_editing_buffer() {
    let mut buf = FakeBuffer::new("hello\n");
    let mut vim = VimState::new();

    let out = feed_str(&mut vim, &mut buf, ":w\n");
    assert_eq!(
        out.last(),
        Some(&Outcome::App(ExCall {
            command: AppCommand::Save,
            args: vec![],
        }))
    );
    assert_eq!(vim.mode(), Mode::Normal);
    assert_eq!(buf.text, "hello\n");

    let _ = feed_str(&mut vim, &mut buf, ":wq");
    assert_eq!(vim.command_line(), Some("wq"));
    assert_eq!(vim.command_line_kind(), Some(':'));
}

#[test]
fn mode_transitions_and_visual_block_clamping() {
    let mut buf = FakeBuffer::new("abcdef\nghijkl\n");
    let mut vim = VimState::new();
    assert_eq!(vim.mode(), Mode::Normal);

    feed_str(&mut vim, &mut buf, "i");
    assert_eq!(vim.mode(), Mode::Insert);
    feed_str(&mut vim, &mut buf, "\x1b");
    assert_eq!(vim.mode(), Mode::Normal);

    feed_str(&mut vim, &mut buf, "V");
    assert_eq!(vim.mode(), Mode::VisualLine);
    feed_str(&mut vim, &mut buf, "\x1b");

    // Enter Visual Block at the end of line 1, then shrink text externally.
    feed_str(&mut vim, &mut buf, "$");
    vim.feed(&Key::ctrl("v"), false, &mut buf);
    assert_eq!(vim.mode(), Mode::VisualBlock);
    let ranges = vim.visual_block_ranges("x").expect("still in VisualBlock");
    assert_eq!(ranges, vec![1..1]);

    vim.exit_visual_mode();
    assert_eq!(vim.mode(), Mode::Normal);
}

#[test]
fn key_notation_round_trips() {
    assert_eq!(Key::plain("a").notation(), "a");
    assert_eq!(Key::ctrl("v").notation(), "<C-v>");
    assert_eq!(Key::plain("escape").notation(), "<Esc>");
    assert_eq!(Key::plain("enter").notation(), "<CR>");
}
