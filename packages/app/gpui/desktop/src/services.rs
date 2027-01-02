use crate::{NativePaseoDesktopEvents, NativePaseoDesktopSpec};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rn_gpui_module::{ArrayBuffer, ModuleError};
use std::future::Future;
use std::io::{Read, Write};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

const MAX_SAFE_INTEGER_F64: f64 = 9_007_199_254_740_991.0;

pub struct PaseoDesktop {
    database: std::sync::Mutex<Option<rusqlite::Connection>>,
}
impl PaseoDesktop {
    fn database(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, Option<rusqlite::Connection>>, ModuleError> {
        let mut guard = self
            .database
            .lock()
            .map_err(|e| ModuleError::new(e.to_string()))?;
        if guard.is_none() {
            let base = std::env::var("XDG_DATA_HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| {
                    std::path::PathBuf::from(std::env::var("HOME").expect("HOME is set"))
                        .join(".local/share")
                });
            let dir = base.join("paseo-gpui");
            std::fs::create_dir_all(&dir).map_err(|e| ModuleError::new(e.to_string()))?;
            *guard = Some(
                rusqlite::Connection::open(dir.join("replica.db"))
                    .map_err(|e| ModuleError::new(e.to_string()))?,
            );
        }
        Ok(guard)
    }
}
impl NativePaseoDesktopSpec for PaseoDesktop {
    fn new(_events: NativePaseoDesktopEvents) -> Self {
        Self {
            database: std::sync::Mutex::new(None),
        }
    }
    fn sqlite(&self, sql: String, params: String) -> Result<String, ModuleError> {
        let fail = |e: rusqlite::Error| ModuleError::new(e.to_string());
        let db = self.database()?;
        let db = db.as_ref().unwrap();
        if params == "batch" {
            db.execute_batch(&sql).map_err(fail)?;
            return Ok("[]".into());
        }
        let values: Vec<serde_json::Value> =
            serde_json::from_str(&params).map_err(|e| ModuleError::new(e.to_string()))?;
        let values: Vec<rusqlite::types::Value> = values
            .into_iter()
            .map(|v| match v {
                serde_json::Value::Null => rusqlite::types::Value::Null,
                serde_json::Value::String(v) => rusqlite::types::Value::Text(v),
                serde_json::Value::Number(v) => v
                    .as_i64()
                    .map(rusqlite::types::Value::Integer)
                    .unwrap_or_else(|| rusqlite::types::Value::Real(v.as_f64().unwrap())),
                _ => rusqlite::types::Value::Text(v.to_string()),
            })
            .collect();
        let mut stmt = db.prepare(&sql).map_err(fail)?;
        let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let mut rows = stmt
            .query(rusqlite::params_from_iter(values))
            .map_err(fail)?;
        let mut results = Vec::new();
        while let Some(row) = rows.next().map_err(fail)? {
            let mut object = serde_json::Map::new();
            for (index, name) in names.iter().enumerate() {
                let value = match row.get_ref(index).map_err(fail)? {
                    rusqlite::types::ValueRef::Null => serde_json::Value::Null,
                    rusqlite::types::ValueRef::Integer(v) => v.into(),
                    rusqlite::types::ValueRef::Real(v) => serde_json::json!(v),
                    rusqlite::types::ValueRef::Text(v) => {
                        String::from_utf8_lossy(v).into_owned().into()
                    }
                    rusqlite::types::ValueRef::Blob(_) => {
                        return Err(ModuleError::new(
                            "Replica store does not support blob columns",
                        ))
                    }
                };
                object.insert(name.clone(), value);
            }
            results.push(object);
        }
        serde_json::to_string(&results).map_err(|e| ModuleError::new(e.to_string()))
    }
    fn hostname(&self) -> Result<String, ModuleError> {
        Ok(normalize_hostname(
            &gethostname::gethostname().to_string_lossy(),
        ))
    }
    fn timezone(&self) -> Result<String, ModuleError> {
        if let Ok(zone) = std::env::var("TZ") {
            let trimmed = zone.trim();
            if !trimmed.is_empty() {
                if let Some(path) = trimmed.strip_prefix(':') {
                    if let Some(iana) = zoneinfo_name(std::path::Path::new(path)) {
                        return Ok(iana);
                    }
                    if let Ok(target) = std::fs::read_link(path) {
                        if let Some(iana) = zoneinfo_name(&target) {
                            return Ok(iana);
                        }
                    }
                }
                return Ok(trimmed.trim_start_matches(':').into());
            }
        }
        if let Ok(path) = std::fs::read_link("/etc/localtime") {
            if let Some(iana) = zoneinfo_name(&path) {
                return Ok(iana);
            }
        }
        Ok(std::fs::read_to_string("/etc/timezone")
            .map(|s| s.trim().into())
            .unwrap_or_else(|_| "UTC".into()))
    }
    fn locale(&self) -> Result<String, ModuleError> {
        Ok(["LC_ALL", "LC_MESSAGES", "LANG"]
            .iter()
            .find_map(|key| std::env::var(key).ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| "en_US.UTF-8".into()))
    }
    fn sha256(&self, text: String) -> Result<String, ModuleError> {
        use sha2::{Digest, Sha256};
        Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
    }
    fn random_bytes(&self, length: f64) -> Result<Vec<f64>, ModuleError> {
        if !length.is_finite() || length < 0.0 || length > 65536.0 || length.fract() != 0.0 {
            return Err(ModuleError::new("Invalid random byte count"));
        }
        let mut bytes = vec![0u8; length as usize];
        std::fs::File::open("/dev/urandom")
            .and_then(|mut source| source.read_exact(&mut bytes))
            .map_err(|error| ModuleError::new(error.to_string()))?;
        Ok(bytes.into_iter().map(f64::from).collect())
    }
    fn set_startup_window_chrome(&self, json: String) -> Result<bool, ModuleError> {
        let path = crate::startup_chrome::chrome_file_path();
        crate::startup_chrome::save_startup_chrome(&path, &json)
            .map(|()| true)
            .map_err(|error| ModuleError::new(error.to_string()))
    }
    async fn deflate_raw(&self, input: ArrayBuffer) -> Result<ArrayBuffer, ModuleError> {
        let bytes = input.into_vec();
        run_on_worker("paseo-deflate-raw", move || deflate_raw_bytes(&bytes)).await
    }
    async fn inflate_raw(
        &self,
        input: ArrayBuffer,
        max_output_bytes: f64,
    ) -> Result<ArrayBuffer, ModuleError> {
        let limit = parse_max_output_bytes(max_output_bytes)?;
        let bytes = input.into_vec();
        run_on_worker("paseo-inflate-raw", move || inflate_raw_bytes(&bytes, limit)).await
    }
}

struct WorkerState<T> {
    result: Option<Result<T, ModuleError>>,
    waker: Option<Waker>,
}

struct WorkerFuture<T> {
    state: Arc<Mutex<WorkerState<T>>>,
}

impl<T> Future for WorkerFuture<T> {
    type Output = Result<T, ModuleError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(result) = state.result.take() {
            return Poll::Ready(result);
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

fn worker_panic_error(payload: Box<dyn std::any::Any + Send>) -> ModuleError {
    let message = payload
        .downcast_ref::<&str>()
        .map(|text| (*text).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panicked".to_string());
    ModuleError::new(format!("compression worker panicked: {message}"))
}

#[cfg(test)]
type WorkerThreadRecorder = Arc<Mutex<Vec<(&'static str, std::thread::ThreadId)>>>;

#[cfg(test)]
thread_local! {
    static WORKER_THREAD_RECORDER: std::cell::RefCell<Option<WorkerThreadRecorder>> =
        const { std::cell::RefCell::new(None) };
}

/// Runs blocking work off both the GPUI main thread and `PaseoDesktop`'s serial
/// `LocalPool` module queue so concurrent compression calls never serialize.
fn run_on_worker<T, F>(name: &'static str, work: F) -> WorkerFuture<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ModuleError> + Send + 'static,
{
    let state = Arc::new(Mutex::new(WorkerState {
        result: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    #[cfg(test)]
    let recorder = WORKER_THREAD_RECORDER.with(|cell| cell.borrow().clone());
    let spawn = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            #[cfg(test)]
            if let Some(recorder) = recorder {
                recorder
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push((name, std::thread::current().id()));
            }
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
                .unwrap_or_else(|payload| Err(worker_panic_error(payload)));
            let waker = {
                let mut guard = worker_state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard.result = Some(outcome);
                guard.waker.take()
            };
            if let Some(waker) = waker {
                waker.wake();
            }
        });
    if let Err(error) = spawn {
        let mut guard = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.result = Some(Err(ModuleError::new(format!(
            "Failed to spawn {name} worker thread: {error}"
        ))));
    }
    WorkerFuture { state }
}

fn deflate_raw_bytes(input: &[u8]) -> Result<ArrayBuffer, ModuleError> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(input)
        .map_err(|error| ModuleError::new(error.to_string()))?;
    let encoded = encoder
        .finish()
        .map_err(|error| ModuleError::new(error.to_string()))?;
    Ok(ArrayBuffer(encoded))
}

fn parse_max_output_bytes(value: f64) -> Result<usize, ModuleError> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > MAX_SAFE_INTEGER_F64 {
        return Err(ModuleError::new("Invalid maxOutputBytes"));
    }
    usize::try_from(value as u64).map_err(|_| ModuleError::new("Invalid maxOutputBytes"))
}

fn inflate_raw_bytes(input: &[u8], max_output_bytes: usize) -> Result<ArrayBuffer, ModuleError> {
    let cap = (max_output_bytes as u64).saturating_add(1);
    let mut decoder = DeflateDecoder::new(input).take(cap);
    let mut output = Vec::new();
    decoder
        .read_to_end(&mut output)
        .map_err(|error| ModuleError::new(error.to_string()))?;
    if output.len() > max_output_bytes {
        return Err(ModuleError::new(format!(
            "Inflated payload exceeded max size ({max_output_bytes} bytes)"
        )));
    }
    Ok(ArrayBuffer(output))
}

fn normalize_hostname(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_local = match trimmed.len().checked_sub(6).and_then(|i| trimmed.get(i..)) {
        Some(suffix) if suffix.eq_ignore_ascii_case(".local") => {
            trimmed[..trimmed.len() - 6].trim()
        }
        _ => trimmed,
    };
    // Match Electron's `hostname().replace(/\.local$/i, "").trim().slice(0, 120) || "Desktop"`.
    let bounded: String = without_local.chars().take(120).collect();
    if bounded.is_empty() {
        "Desktop".to_string()
    } else {
        bounded
    }
}

fn zoneinfo_name(path: &std::path::Path) -> Option<String> {
    path.to_string_lossy()
        .split_once("/zoneinfo/")
        .map(|(_, zone)| zone.trim().to_owned())
        .filter(|zone| !zone.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rn_gpui_module::ArrayBuffer;
    use std::sync::{Arc, Condvar, Mutex};
    use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
    use std::time::{Duration, Instant};

    const TEST_TIMEOUT: Duration = Duration::from_secs(10);

    fn service() -> PaseoDesktop {
        PaseoDesktop {
            database: std::sync::Mutex::new(Some(rusqlite::Connection::open_in_memory().unwrap())),
        }
    }

    fn thread_waker(thread: std::thread::Thread) -> Waker {
        fn clone(data: *const ()) -> RawWaker {
            let thread = unsafe { Arc::from_raw(data as *const std::thread::Thread) };
            let cloned = Arc::clone(&thread);
            std::mem::forget(thread);
            RawWaker::new(Arc::into_raw(cloned) as *const (), &VTABLE)
        }
        fn wake(data: *const ()) {
            let thread = unsafe { Arc::from_raw(data as *const std::thread::Thread) };
            thread.unpark();
        }
        fn wake_by_ref(data: *const ()) {
            let thread = unsafe { &*(data as *const std::thread::Thread) };
            thread.unpark();
        }
        fn drop_waker(data: *const ()) {
            unsafe { drop(Arc::from_raw(data as *const std::thread::Thread)) };
        }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, wake, wake_by_ref, drop_waker);
        unsafe {
            Waker::from_raw(RawWaker::new(
                Arc::into_raw(Arc::new(thread)) as *const (),
                &VTABLE,
            ))
        }
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        let mut future = Box::pin(future);
        let waker = thread_waker(std::thread::current());
        let mut cx = Context::from_waker(&waker);
        let deadline = Instant::now() + TEST_TIMEOUT;
        loop {
            match future.as_mut().poll(&mut cx) {
                Poll::Ready(value) => return value,
                Poll::Pending => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    assert!(!remaining.is_zero(), "timed out waiting for worker future");
                    std::thread::park_timeout(remaining);
                }
            }
        }
    }

    struct RecorderGuard(WorkerThreadRecorder);

    impl RecorderGuard {
        fn install() -> Self {
            let recorder = Arc::new(Mutex::new(Vec::new()));
            WORKER_THREAD_RECORDER.with(|cell| {
                *cell.borrow_mut() = Some(Arc::clone(&recorder));
            });
            Self(recorder)
        }

        fn entries(&self) -> Vec<(&'static str, std::thread::ThreadId)> {
            self.0.lock().unwrap().clone()
        }
    }

    impl Drop for RecorderGuard {
        fn drop(&mut self) {
            WORKER_THREAD_RECORDER.with(|cell| {
                *cell.borrow_mut() = None;
            });
        }
    }

    /// Bounded two-party rendezvous so a serialization regression fails instead of hanging.
    struct BoundedBarrier {
        count: Mutex<usize>,
        cv: Condvar,
        target: usize,
    }

    impl BoundedBarrier {
        fn new(target: usize) -> Self {
            Self {
                count: Mutex::new(0),
                cv: Condvar::new(),
                target,
            }
        }

        fn wait(&self, timeout: Duration) -> Result<(), &'static str> {
            let deadline = Instant::now() + timeout;
            let mut arrived = self.count.lock().unwrap();
            *arrived += 1;
            if *arrived >= self.target {
                self.cv.notify_all();
                return Ok(());
            }
            while *arrived < self.target {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err("timed out waiting at concurrency barrier");
                }
                let (next, _) = self.cv.wait_timeout(arrived, remaining).unwrap();
                arrived = next;
            }
            Ok(())
        }
    }

    #[test]
    fn deflate_raw_and_inflate_raw_round_trip_empty_small_and_large_payloads() {
        let service = service();
        let empty_compressed = block_on(service.deflate_raw(ArrayBuffer(Vec::new()))).unwrap();
        assert_eq!(empty_compressed.as_slice(), &[0x03, 0x00]);
        let empty_inflated = block_on(service.inflate_raw(empty_compressed, 0.0)).unwrap();
        assert!(empty_inflated.as_slice().is_empty());

        let small = b"hello paseo relay deflate-raw compression!".repeat(8);
        let small_compressed = block_on(service.deflate_raw(ArrayBuffer(small.clone()))).unwrap();
        assert!(small_compressed.as_slice().len() < small.len());
        let small_inflated =
            block_on(service.inflate_raw(small_compressed, small.len() as f64)).unwrap();
        assert_eq!(small_inflated.as_slice(), small.as_slice());

        let large = br#"{"type":"timeline","text":"repeated relay payload chunk"}"#.repeat(70_000);
        let large_compressed = block_on(service.deflate_raw(ArrayBuffer(large.clone()))).unwrap();
        assert!(large_compressed.as_slice().len() < large.len() / 5);
        let large_inflated =
            block_on(service.inflate_raw(large_compressed, large.len() as f64)).unwrap();
        assert_eq!(large_inflated.as_slice(), large.as_slice());
    }

    #[test]
    fn inflate_raw_enforces_exact_max_output_bytes_and_rejects_bombs_and_invalid_limits() {
        let service = service();
        let exact = vec![b'x'; 4096];
        let compressed = block_on(service.deflate_raw(ArrayBuffer(exact.clone()))).unwrap();

        let ok = block_on(service.inflate_raw(compressed.clone(), 4096.0)).unwrap();
        assert_eq!(ok.as_slice(), exact.as_slice());

        let too_small = block_on(service.inflate_raw(compressed, 4095.0))
            .expect_err("limit one byte below output must fail");
        assert!(too_small.message.to_lowercase().contains("max"));

        let bomb = vec![0u8; 16 * 1024 * 1024];
        let bomb_compressed = block_on(service.deflate_raw(ArrayBuffer(bomb))).unwrap();
        assert!(bomb_compressed.as_slice().len() < 128 * 1024);
        let rejected = block_on(service.inflate_raw(bomb_compressed, 64.0 * 1024.0))
            .expect_err("decompression bomb must be rejected");
        assert!(rejected.message.to_lowercase().contains("max"));

        for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0, 1.5, 1e20] {
            let err = block_on(service.inflate_raw(ArrayBuffer(vec![0x03, 0x00]), invalid))
                .expect_err("invalid maxOutputBytes must fail");
            assert!(err.message.to_lowercase().contains("maxoutputbytes"));
        }
    }

    #[test]
    fn inflate_raw_rejects_corrupt_and_empty_streams() {
        let service = service();
        assert!(block_on(service.inflate_raw(ArrayBuffer(Vec::new()), 1024.0)).is_err());
        assert!(
            block_on(service.inflate_raw(ArrayBuffer(vec![0xff, 0xfe, 0xfd, 0x00]), 1024.0))
                .is_err()
        );
        // Valid zlib-wrapped stream is not valid raw deflate.
        assert!(
            block_on(service.inflate_raw(ArrayBuffer(vec![0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]), 1024.0))
                .is_err()
        );
    }

    #[test]
    fn codec_methods_execute_on_worker_threads_without_serializing() {
        let service = service();
        let caller_thread = std::thread::current().id();
        let payload = b"paseo-worker-thread-verification".repeat(32);

        // Record actual worker thread IDs deterministically inside both service methods,
        // independent of whether a worker completes before the first poll().
        let recorder = RecorderGuard::install();
        let compressed = block_on(service.deflate_raw(ArrayBuffer(payload.clone()))).unwrap();
        let inflated = block_on(service.inflate_raw(compressed, payload.len() as f64)).unwrap();
        assert_eq!(inflated.as_slice(), payload.as_slice());

        let recorded = recorder.entries();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].0, "paseo-deflate-raw");
        assert_ne!(recorded[0].1, caller_thread);
        assert_eq!(recorded[1].0, "paseo-inflate-raw");
        assert_ne!(recorded[1].1, caller_thread);
        drop(recorder);

        // Verify two worker jobs overlap concurrently on distinct threads with bounded timeout.
        let barrier = Arc::new(BoundedBarrier::new(2));
        let seen_threads = Arc::new(Mutex::new(Vec::new()));

        let b1 = Arc::clone(&barrier);
        let t1 = Arc::clone(&seen_threads);
        let mut fut1 = Box::pin(run_on_worker("paseo-deflate-test-1", move || {
            t1.lock().unwrap().push(std::thread::current().id());
            b1.wait(TEST_TIMEOUT).map_err(ModuleError::new)?;
            Ok(1usize)
        }));

        let b2 = Arc::clone(&barrier);
        let t2 = Arc::clone(&seen_threads);
        let mut fut2 = Box::pin(run_on_worker("paseo-deflate-test-2", move || {
            t2.lock().unwrap().push(std::thread::current().id());
            b2.wait(TEST_TIMEOUT).map_err(ModuleError::new)?;
            Ok(2usize)
        }));

        let waker = thread_waker(std::thread::current());
        let mut cx = Context::from_waker(&waker);
        let deadline = Instant::now() + TEST_TIMEOUT;
        let mut r1 = None;
        let mut r2 = None;
        while r1.is_none() || r2.is_none() {
            if r1.is_none() {
                if let Poll::Ready(value) = fut1.as_mut().poll(&mut cx) {
                    r1 = Some(value.unwrap());
                }
            }
            if r2.is_none() {
                if let Poll::Ready(value) = fut2.as_mut().poll(&mut cx) {
                    r2 = Some(value.unwrap());
                }
            }
            if r1.is_none() || r2.is_none() {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(!remaining.is_zero(), "timed out waiting for concurrent workers");
                std::thread::park_timeout(remaining);
            }
        }
        assert_eq!((r1, r2), (Some(1), Some(2)));
        let threads = seen_threads.lock().unwrap();
        assert_eq!(threads.len(), 2);
        assert_ne!(threads[0], caller_thread);
        assert_ne!(threads[1], caller_thread);
        assert_ne!(threads[0], threads[1]);

        let panicked = block_on(run_on_worker::<(), _>("paseo-deflate-panic", || {
            panic!("boom");
        }));
        assert!(panicked.is_err());
    }

    #[test]
    fn crypto_matches_sha256_and_bounds_random_requests() {
        let service = service();
        assert_eq!(
            service.sha256("abc".into()).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(service.random_bytes(32.0).unwrap().len(), 32);
        assert!(service.random_bytes(65537.0).is_err());
        assert!(service.random_bytes(-1.0).is_err());
    }
    #[test]
    fn replica_transactions_bind_values_and_roll_back() {
        let service = service();
        service
            .sqlite(
                "CREATE TABLE rows (key TEXT PRIMARY KEY, value TEXT);".into(),
                "batch".into(),
            )
            .unwrap();
        service
            .sqlite(
                "INSERT INTO rows VALUES (?, ?)".into(),
                r#"["key","quoted ' value"]"#.into(),
            )
            .unwrap();
        service
            .sqlite(
                "BEGIN IMMEDIATE; DELETE FROM rows; ROLLBACK;".into(),
                "batch".into(),
            )
            .unwrap();
        let result = service
            .sqlite("SELECT key, value FROM rows".into(), "[]".into())
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&result).unwrap(),
            serde_json::json!([{"key":"key","value":"quoted ' value"}])
        );
    }

    #[test]
    fn hostname_strips_local_suffix_trims_and_falls_back_to_desktop() {
        assert_eq!(normalize_hostname("MacBook-Pro.local"), "MacBook-Pro");
        assert_eq!(normalize_hostname("  My-Mac.LOCAL  "), "My-Mac");
        assert_eq!(normalize_hostname("host .local"), "host");
        assert_eq!(normalize_hostname("host.local.domain"), "host.local.domain");
        assert_eq!(normalize_hostname(""), "Desktop");
        assert_eq!(normalize_hostname("   "), "Desktop");
        assert_eq!(normalize_hostname(".local"), "Desktop");
        assert_eq!(normalize_hostname("café"), "café");
        assert_eq!(normalize_hostname(&"a".repeat(140)).chars().count(), 120);

        let host = service().hostname().unwrap();
        assert!(!host.is_empty());
        assert!(!host.to_ascii_lowercase().ends_with(".local"));
    }
}
