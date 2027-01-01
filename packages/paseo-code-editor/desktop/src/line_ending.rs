//! Line separator handling and normalization for emitted edits.
//!
//! GPUI Kit 0.10.0 hardcodes `"\n"` in `Enter` (`state.rs:2452`), so CRLF/CR
//! files would otherwise mix `\r\n` and `\n` after pressing Enter or pasting.

use std::borrow::Cow;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LineSeparator {
    #[default]
    Lf,
    CrLf,
    Cr,
}

impl LineSeparator {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "\r\n" => Self::CrLf,
            "\r" => Self::Cr,
            _ => Self::Lf,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lf => "\n",
            Self::CrLf => "\r\n",
            Self::Cr => "\r",
        }
    }

    /// Rewrites every line break (`\r\n`, `\r`, or `\n`) in `text` to `self`,
    /// returning borrowed input when no rewrite is needed.
    pub fn normalize(self, text: &str) -> Cow<'_, str> {
        if self.is_normalized(text) {
            return Cow::Borrowed(text);
        }
        let target = self.as_str();
        let mut out = String::with_capacity(text.len());
        let bytes = text.as_bytes();
        let mut i = 0;
        let mut copied = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'\r' => {
                    out.push_str(&text[copied..i]);
                    out.push_str(target);
                    i += if bytes.get(i + 1) == Some(&b'\n') {
                        2
                    } else {
                        1
                    };
                    copied = i;
                }
                b'\n' => {
                    out.push_str(&text[copied..i]);
                    out.push_str(target);
                    i += 1;
                    copied = i;
                }
                _ => i += 1,
            }
        }
        out.push_str(&text[copied..]);
        Cow::Owned(out)
    }

    fn is_normalized(self, text: &str) -> bool {
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            match (self, bytes[i]) {
                (Self::Lf, b'\r') => return false,
                (Self::Cr, b'\n') => return false,
                (Self::CrLf, b'\n') => return false,
                (Self::CrLf, b'\r') => {
                    if bytes.get(i + 1) != Some(&b'\n') {
                        return false;
                    }
                    i += 1;
                }
                _ => {}
            }
            i += 1;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_without_doubling_or_mixing() {
        assert_eq!(
            LineSeparator::CrLf.normalize("a\r\nb\nc\rd"),
            "a\r\nb\r\nc\r\nd"
        );
        assert_eq!(LineSeparator::Lf.normalize("a\r\nb\rc\nd"), "a\nb\nc\nd");
        assert_eq!(LineSeparator::Cr.normalize("a\r\nb\nc\rd"), "a\rb\rc\rd");
        assert!(matches!(
            LineSeparator::CrLf.normalize("a\r\nb\r\n"),
            Cow::Borrowed(_)
        ));
    }
}
