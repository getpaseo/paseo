//! OSC 7 reports the shell's directory as a URL. The pty may run on another
//! machine than this process, so the host is returned rather than judged.
//!
//! The accepted forms are the ones Ghostty's own app accepts.

use percent_encoding::percent_decode;

/// A directory the shell reported with OSC 7.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkingDirectory {
    /// `None` when the report names no host, or `localhost`. Both mean the
    /// pty's own machine, as does its hostname, which only its owner knows.
    pub host: Option<String>,
    pub path: String,
}

/// Decodes the raw value the terminal stored, or `None` if it is not a
/// directory.
pub(crate) fn decode(report: &[u8]) -> Option<WorkingDirectory> {
    let report = std::str::from_utf8(report).ok()?;
    let (scheme, rest) = report.split_once("://")?;
    let encoded = match scheme.to_ascii_lowercase().as_str() {
        "file" => true,
        "kitty-shell-cwd" => false,
        _ => return None,
    };
    let slash = rest.find('/')?;
    let (host, mut path) = rest.split_at(slash);
    if encoded {
        path = path.split(['?', '#']).next()?;
    }
    let path = if encoded {
        percent_decode(path.as_bytes())
            .decode_utf8()
            .ok()?
            .into_owned()
    } else {
        path.to_owned()
    };
    let names_no_other_host = host.is_empty() || host.eq_ignore_ascii_case("localhost");
    Some(WorkingDirectory {
        host: (!names_no_other_host).then(|| host.to_owned()),
        path: without_slash_before_drive(path),
    })
}

fn without_slash_before_drive(path: String) -> String {
    match path.as_bytes() {
        [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => path[1..].to_owned(),
        _ => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_the_host_and_the_directory() {
        for (report, host, path) in [
            ("file:///tmp/a%20b", None, "/tmp/a b"),
            ("FILE://LocalHost/tmp?x#y", None, "/tmp"),
            ("file://build-box/srv", Some("build-box"), "/srv"),
            ("kitty-shell-cwd:///tmp/100%#1", None, "/tmp/100%#1"),
            ("file:///C:/Users", None, "C:/Users"),
        ] {
            let expected = WorkingDirectory {
                host: host.map(str::to_owned),
                path: path.to_owned(),
            };
            assert_eq!(decode(report.as_bytes()), Some(expected), "{report}");
        }
    }

    #[test]
    fn ignores_values_that_are_not_a_directory() {
        for report in [
            "https://localhost/tmp",
            "/tmp",
            "file://localhost",
            "file:///%ff",
            "",
        ] {
            assert_eq!(decode(report.as_bytes()), None, "{report}");
        }
    }
}
