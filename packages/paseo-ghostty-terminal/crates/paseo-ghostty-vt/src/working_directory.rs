//! OSC 7 reports the shell's directory as a URL. Only a directory on this host
//! is useful to the caller.
//!
//! The accepted forms are the ones Ghostty's own app accepts.

use percent_encoding::percent_decode;

/// Decodes the raw value the terminal stored, or `None` if it is not a local
/// directory.
pub(crate) fn local_directory(report: &[u8]) -> Option<String> {
    let report = std::str::from_utf8(report).ok()?;
    let (scheme, rest) = report.split_once("://")?;
    let encoded = match scheme.to_ascii_lowercase().as_str() {
        "file" => true,
        "kitty-shell-cwd" => false,
        _ => return None,
    };
    let slash = rest.find('/')?;
    let (host, mut path) = rest.split_at(slash);
    if !is_local(host) {
        return None;
    }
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
    Some(without_slash_before_drive(path))
}

fn without_slash_before_drive(path: String) -> String {
    match path.as_bytes() {
        [b'/', drive, b':', ..] if drive.is_ascii_alphabetic() => path[1..].to_owned(),
        _ => path,
    }
}

fn is_local(host: &str) -> bool {
    host.is_empty()
        || host.eq_ignore_ascii_case("localhost")
        || hostname().is_some_and(|name| host.eq_ignore_ascii_case(&name))
}

fn hostname() -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the buffer is valid for the length passed.
    let result = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };
    if result != 0 {
        return None;
    }
    let length = buffer.iter().position(|byte| *byte == 0)?;
    String::from_utf8(buffer[..length].to_vec()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(report: &str) -> Option<String> {
        local_directory(report.as_bytes())
    }

    #[test]
    fn decodes_directories_on_this_host() {
        let host = hostname().unwrap();
        for (report, directory) in [
            ("file:///tmp/a%20b".to_owned(), "/tmp/a b"),
            ("FILE://localhost/tmp?x#y".to_owned(), "/tmp"),
            (format!("file://{host}/srv"), "/srv"),
            ("kitty-shell-cwd:///tmp/100%#1".to_owned(), "/tmp/100%#1"),
            ("file:///C:/Users".to_owned(), "C:/Users"),
        ] {
            assert_eq!(decode(&report).as_deref(), Some(directory), "{report}");
        }
    }

    #[test]
    fn ignores_other_hosts_and_other_values() {
        for report in [
            "file://elsewhere.invalid/tmp",
            "https://localhost/tmp",
            "/tmp",
            "file://localhost",
            "",
        ] {
            assert_eq!(decode(report), None, "{report}");
        }
    }
}
