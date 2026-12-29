//! Ex commands delegated to the host (`:w`, `:write`, `:wq`, `:x`, `:xit`).

/// Host-level commands reachable from Ex mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AppCommand {
    /// `:w`, `:write`.
    Save,
    /// `:wq`, `:x`, `:xit`.
    SaveAndClose,
}

/// One ex-command definition: `(full name, shortest accepted prefix, command)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExCommand {
    /// Full name (`write`).
    pub name: &'static str,
    /// Shortest accepted abbreviation (`w`).
    pub prefix: &'static str,
    /// What it does.
    pub command: AppCommand,
}

/// Ex commands routed to the host. Engine-native commands (`:noh`, `:s`, `:<n>`)
/// are handled directly by [`crate::VimState`].
pub const EX_COMMANDS: [ExCommand; 3] = [
    ExCommand {
        name: "write",
        prefix: "w",
        command: AppCommand::Save,
    },
    ExCommand {
        name: "wq",
        prefix: "wq",
        command: AppCommand::SaveAndClose,
    },
    ExCommand {
        name: "xit",
        prefix: "x",
        command: AppCommand::SaveAndClose,
    },
];

/// A parsed host ex command with its whitespace-split arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExCall {
    /// Command.
    pub command: AppCommand,
    /// Arguments after the command word.
    pub args: Vec<String>,
}

/// Parse an ex line (without the leading `:`). A word `c` selects the entry whose
/// `name.starts_with(c) && c.starts_with(prefix)` (vim abbreviation rule, case-sensitive).
/// Returns `None` for commands handled natively by the engine (`:s`, `:noh`, `:<n>`, ...)
/// or unknown ones.
pub fn parse(line: &str) -> Option<ExCall> {
    let line = line.trim_start().trim_start_matches(':').trim_start();
    // Like codemirror-vim, the command name is the leading run of word chars.
    let name_len = line
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(line.len());
    let (word, rest) = line.split_at(name_len);
    if word.is_empty() {
        return None;
    }
    let entry = EX_COMMANDS
        .iter()
        .find(|c| c.name.starts_with(word) && word.starts_with(c.prefix))?;
    let args = rest.split_whitespace().map(str::to_owned).collect();
    Some(ExCall {
        command: entry.command,
        args,
    })
}
