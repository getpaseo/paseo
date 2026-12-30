//! Key representation normalized from host keystrokes.

/// A key event normalized by the host (e.g. from GPUI `Keystroke`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Key {
    /// Key name (`"a"`, `"escape"`, `"enter"`, `"backspace"`, `"left"`, ...), already shifted.
    pub key: String,
    /// Ctrl held.
    pub ctrl: bool,
    /// Alt held.
    pub alt: bool,
}

impl Key {
    /// Unmodified key.
    pub fn plain(key: &str) -> Self {
        Self {
            key: key.to_owned(),
            ctrl: false,
            alt: false,
        }
    }

    /// Ctrl + key.
    pub fn ctrl(key: &str) -> Self {
        Self {
            key: key.to_owned(),
            ctrl: true,
            alt: false,
        }
    }

    /// Vim notation (`"<C-f>"`, `"a"`, `"<Esc>"`).
    pub fn notation(&self) -> String {
        let base = match self.key.as_str() {
            "escape" | "esc" => "Esc",
            "enter" | "return" => "CR",
            "backspace" => "BS",
            "tab" => "Tab",
            "space" | " " => "Space",
            "delete" => "Del",
            "left" => "Left",
            "right" => "Right",
            "up" => "Up",
            "down" => "Down",
            "home" => "Home",
            "end" => "End",
            "pageup" => "PageUp",
            "pagedown" => "PageDown",
            other => other,
        };
        let single = base.chars().count() == 1;
        if !self.ctrl && !self.alt && single && base != " " {
            return base.to_owned();
        }
        let mut out = String::from("<");
        if self.ctrl {
            out.push_str("C-");
        }
        if self.alt {
            out.push_str("A-");
        }
        out.push_str(base);
        out.push('>');
        out
    }
}
