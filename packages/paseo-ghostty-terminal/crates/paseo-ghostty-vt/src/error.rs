use crate::ffi;

/// A call that `libghostty-vt` rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    OutOfMemory,
    /// An argument was outside what the library accepts, such as zero columns.
    InvalidValue,
    Failed(i32),
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::OutOfMemory => formatter.write_str("libghostty-vt ran out of memory"),
            Error::InvalidValue => formatter.write_str("libghostty-vt rejected a value"),
            Error::Failed(code) => write!(formatter, "libghostty-vt failed with code {code}"),
        }
    }
}

impl std::error::Error for Error {}

pub(crate) fn check(result: ffi::GhosttyResult) -> Result<(), Error> {
    match result {
        ffi::GHOSTTY_SUCCESS => Ok(()),
        ffi::GHOSTTY_OUT_OF_MEMORY => Err(Error::OutOfMemory),
        ffi::GHOSTTY_INVALID_VALUE => Err(Error::InvalidValue),
        code => Err(Error::Failed(code)),
    }
}

/// For reads that can only fail if this crate passes the wrong thing.
pub(crate) fn expect(result: ffi::GhosttyResult) {
    if let Err(error) = check(result) {
        panic!("{error}");
    }
}

/// Like [`expect`], for reads where "there is no value" is a normal answer.
pub(crate) fn present(result: ffi::GhosttyResult) -> bool {
    if result == ffi::GHOSTTY_NO_VALUE {
        return false;
    }
    expect(result);
    true
}

/// Runs an encoder that reports the size it needs when the buffer is too small.
/// Almost all sequences fit on the stack; a composed word or a paste does not.
pub(crate) fn encode(
    mut call: impl FnMut(*mut u8, usize, *mut usize) -> ffi::GhosttyResult,
) -> Result<Vec<u8>, Error> {
    let mut short = [0; 128];
    let mut written = 0;
    let result = call(short.as_mut_ptr(), short.len(), &mut written);
    if result != ffi::GHOSTTY_OUT_OF_SPACE {
        check(result)?;
        return Ok(short[..written].to_vec());
    }
    let mut long = vec![0; written];
    check(call(long.as_mut_ptr(), long.len(), &mut written))?;
    long.truncate(written);
    Ok(long)
}
