//! Drives the crate the way the app's autolinked entry point and JS do.

/// The entry point the autolinker generates for an app that depends on this
/// package. `scripts/test-desktop.mjs` runs it.
mod autolinked {
    include!(env!("PASEO_AUTOLINK_LIB"));
}

use std::sync::mpsc;
use std::sync::Arc;

use react_native_gpui::host_component;
use rn_gpui_module::{
    sink_calls, ArrayBuffer, EventEmitter, IntoValue, MethodKind, ModuleInstance, ModuleQueue,
    ModuleThread, SinkCall, Value,
};

const MODULE: u64 = 7;

#[test]
fn one_package_registers_a_view_and_a_binary_module() {
    // Panics unless every declared host component has a Rust implementation.
    autolinked::ensure_linked();
    host_component::freeze();
    assert!(host_component::entry(0).unwrap().is_registered());

    let descriptor = rn_gpui_module::descriptor("NativeGhosttyTerminal").unwrap();
    // Nothing runs on the JS thread.
    assert_eq!(descriptor.thread, ModuleThread::Own);
    for method in descriptor.methods {
        assert_ne!(method.kind, MethodKind::Value, "{}", method.name);
    }
    let index = |name: &str| {
        descriptor
            .methods
            .iter()
            .position(|method| method.name == name)
            .unwrap()
    };
    let module: Arc<dyn ModuleInstance> = (descriptor.create)(EventEmitter::new(MODULE));

    let create = module
        .clone()
        .call_promise(index("createSession"), vec![session("a"), config()])
        .unwrap();
    futures::executor::block_on(create).unwrap();

    let queue = ModuleQueue::new("test");
    let call = |name: &str, args: Vec<Value>| {
        let job = module.clone().prepare_void(index(name), args).unwrap();
        queue.post(Box::new(move || Box::pin(async move { job() })));
        let (done, finished) = mpsc::channel();
        queue.post(Box::new(move || {
            Box::pin(async move { done.send(()).unwrap() })
        }));
        finished.recv().unwrap();
        mode_changes()
    };

    let paste = call("writeOutput", vec![session("a"), bytes(b"\x1b[?2004h")]);
    assert_eq!(paste.len(), 1);
    assert!(matches!(field(&paste[0], "sessionId"), Value::String(id) if id == "a"));
    assert!(matches!(
        field(&paste[0], "bracketedPaste"),
        Value::Bool(true)
    ));

    assert!(call("replayBegin", vec![session("a")]).is_empty());
    assert!(call("replayData", vec![session("a"), bytes(b"\x1b[?1049h")]).is_empty());
    let end_module = module.clone();
    let end_index = index("replayEnd");
    let (done, finished) = mpsc::channel();
    queue.post(Box::new(move || {
        Box::pin(async move {
            end_module
                .call_promise(end_index, vec![session("a")])
                .unwrap()
                .await
                .unwrap();
            done.send(()).unwrap();
        })
    }));
    finished.recv().unwrap();
    let replayed = mode_changes();
    assert_eq!(replayed.len(), 1);
    assert!(matches!(
        field(&replayed[0], "alternateScreen"),
        Value::Bool(true)
    ));
    assert!(matches!(
        field(&replayed[0], "bracketedPaste"),
        Value::Bool(false)
    ));

    call(
        "resize",
        vec![session("a"), Value::Number(100.0), Value::Number(30.0)],
    );
    call("setTheme", vec![session("a"), theme(0x10_2030)]);
    call("clear", vec![session("a")]);

    call("destroySession", vec![session("a")]);
    // Output still in flight for a destroyed session is dropped. A terminal
    // that survived would report this mode change.
    assert!(call("writeOutput", vec![session("a"), bytes(b"\x1b[?2004h")]).is_empty());
}

fn session(id: &str) -> Value {
    Value::String(id.to_string())
}

fn bytes(data: &[u8]) -> Value {
    ArrayBuffer(data.to_vec()).into_value()
}

fn theme(background: u32) -> Value {
    Value::object([
        ("foreground", Value::Number(f64::from(0xff_ffff))),
        ("background", Value::Number(f64::from(background))),
        ("cursor", Value::Number(f64::from(0xff_ffff))),
        (
            "selectionBackground",
            Value::Number(f64::from(0x33ff_ffff_u32)),
        ),
        (
            "ansi",
            Value::Array((0..16).map(|_| Value::Number(0.0)).collect()),
        ),
    ])
}

fn config() -> Value {
    Value::object([
        ("cols", Value::Number(80.0)),
        ("rows", Value::Number(24.0)),
        ("characterWidths", Value::String("graphemes".to_string())),
        ("scrollbackLines", Value::Number(100.0)),
        ("theme", theme(0)),
    ])
}

/// The `onInputModeChange` payloads emitted since the last call, and no errors.
fn mode_changes() -> Vec<Value> {
    sink_calls()
        .into_iter()
        .map(|call| match call {
            SinkCall::EmitEvent {
                module: MODULE,
                event,
                value: Some(value),
            } if event == "onInputModeChange" => value,
            other => panic!("unexpected {other:?}"),
        })
        .collect()
}

fn field<'a>(payload: &'a Value, key: &str) -> &'a Value {
    let Value::Object(entries) = payload else {
        panic!("not an object: {payload:?}");
    };
    let entry = entries.iter().find(|(name, _)| name == key);
    &entry.unwrap_or_else(|| panic!("no {key} in {payload:?}")).1
}
