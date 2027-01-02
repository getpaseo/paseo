//! Compares the generated bindings with the layout the linked library reports
//! about itself, so a header that drifts from the binary fails here.

use std::collections::HashMap;
use std::ffi::CStr;

use serde_json::Value;

use crate::ffi;

pub(crate) struct AbiType {
    name: &'static str,
    size: usize,
    align: usize,
    fields: &'static [(&'static str, usize)],
}

include!(concat!(env!("OUT_DIR"), "/abi_table.rs"));

use ffi::*;

fn manifest() -> Value {
    // SAFETY: returns a static, NUL-terminated JSON document.
    let json = unsafe { CStr::from_ptr(ffi::ghostty_type_json()) };
    serde_json::from_slice(json.to_bytes()).unwrap()
}

#[test]
fn the_linked_library_is_the_pinned_version() {
    let pin: Value = serde_json::from_str(include_str!("../../../VERSION")).unwrap();
    assert_eq!(crate::library_version(), pin["version"].as_str().unwrap());
    assert_eq!(manifest()["library_version"], pin["version"]);
}

#[test]
fn bindings_match_the_library_layout() {
    let bound: HashMap<&str, &AbiType> = TYPES.iter().map(|bound| (bound.name, bound)).collect();
    let constants: HashMap<&str, i128> = CONSTANTS.iter().copied().collect();
    let manifest = manifest();
    let types = manifest["types"].as_object().unwrap();
    let mut mismatches = Vec::new();
    let mut checked = 0;

    for (name, expected) in types {
        match expected["kind"].as_str().unwrap() {
            "struct" | "union" | "alias" | "packed" => {
                let Some(actual) = bound.get(name.as_str()) else {
                    mismatches.push(format!("{name} is not bound"));
                    continue;
                };
                checked += 1;
                let size = expected["size"].as_u64().unwrap() as usize;
                let align = expected["align"].as_u64().unwrap() as usize;
                if (actual.size, actual.align) != (size, align) {
                    mismatches.push(format!(
                        "{name}: size/align {}/{} != {size}/{align}",
                        actual.size, actual.align
                    ));
                }
                let Some(fields) = expected["fields"].as_object() else {
                    continue;
                };
                if fields.len() != actual.fields.len() {
                    mismatches.push(format!("{name}: field count"));
                }
                for (field, layout) in fields {
                    let offset = layout["offset"].as_u64().unwrap() as usize;
                    // bindgen adds `_` to names that are Rust keywords.
                    let found = actual.fields.iter().find(|(bound, _)| {
                        *bound == field || bound.strip_suffix('_') == Some(field)
                    });
                    if found.map(|(_, offset)| *offset) != Some(offset) {
                        mismatches.push(format!("{name}.{field}: {found:?} != {offset}"));
                    }
                }
            }
            "enum" => {
                checked += 1;
                let prefix = expected["prefix"].as_str().unwrap();
                for (key, value) in expected["values"].as_object().unwrap() {
                    let constant = format!("{prefix}{key}");
                    let value = i128::from(value.as_i64().unwrap());
                    if constants.get(constant.as_str()) != Some(&value) {
                        mismatches.push(format!(
                            "{constant}: {:?} != {value}",
                            constants.get(constant.as_str())
                        ));
                    }
                }
            }
            // Opaque handles have no layout, and no callback is registered.
            "opaque" | "callback" => {}
            kind => mismatches.push(format!("{name}: unknown kind {kind}")),
        }
    }

    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
    assert!(checked > 100, "only {checked} types in the manifest");
}

/// The style flags come from macros, so the manifest's bit positions check them.
#[test]
fn style_flags_match_the_library_layout() {
    let manifest = manifest();
    let bits = &manifest["types"]["GhosttyStyleFlags"]["bits"];
    for (name, flag) in [
        ("bold", GHOSTTY_STYLE_FLAG_BOLD),
        ("italic", GHOSTTY_STYLE_FLAG_ITALIC),
        ("faint", GHOSTTY_STYLE_FLAG_FAINT),
        ("blink", GHOSTTY_STYLE_FLAG_BLINK),
        ("inverse", GHOSTTY_STYLE_FLAG_INVERSE),
        ("invisible", GHOSTTY_STYLE_FLAG_INVISIBLE),
        ("strikethrough", GHOSTTY_STYLE_FLAG_STRIKETHROUGH),
        ("overline", GHOSTTY_STYLE_FLAG_OVERLINE),
    ] {
        assert_eq!(
            u64::from(flag.trailing_zeros()),
            bits[name]["lsb"],
            "{name}"
        );
    }
    assert_eq!(
        u64::from(GHOSTTY_STYLE_UNDERLINE_SHIFT),
        bits["underline"]["lsb"]
    );
}
