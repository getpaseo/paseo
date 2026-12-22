//! Fetches the official libghostty-vt, links it, and generates bindings from the
//! headers that shipped with it. Nothing about the C ABI is written by hand.

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let package = manifest.join("../..");
    let script = package.join("scripts/prepare-libghostty-vt.mjs");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());

    println!("cargo:rerun-if-changed={}", script.display());
    for input in ["VERSION", "../../scripts/lib/minisign.mjs"] {
        println!("cargo:rerun-if-changed={}", package.join(input).display());
    }
    for name in ["ZIG", "PASEO_GHOSTTY_CACHE_DIR", "XDG_CACHE_HOME", "HOME"] {
        println!("cargo:rerun-if-env-changed={name}");
    }

    let prefix = prepare(&script);
    let library = prefix.join("lib");
    let include = prefix.join("include");
    // Reruns this script if the cache is deleted from under an old build.
    println!(
        "cargo:rerun-if-changed={}",
        library.join("libghostty-vt.a").display()
    );
    println!("cargo:rustc-link-search=native={}", library.display());
    println!("cargo:rustc-link-lib=static=ghostty-vt");

    let bindings = bindgen::Builder::default()
        .header(include.join("ghostty/vt.h").to_str().unwrap())
        .clang_arg(format!("-I{}", include.display()))
        .clang_arg("-DGHOSTTY_STATIC")
        .allowlist_item("(ghostty|Ghostty|GHOSTTY).*")
        .default_enum_style(bindgen::EnumVariation::Consts)
        .prepend_enum_name(false)
        .derive_default(true)
        .layout_tests(false)
        .formatter(bindgen::Formatter::Prettyplease)
        .generate_comments(false)
        .generate()
        .expect("bindgen failed on the libghostty-vt headers")
        .to_string();

    fs::write(out.join("bindings.rs"), &bindings).unwrap();
    fs::write(out.join("macros.rs"), macro_constants(&include)).unwrap();
    fs::write(out.join("abi_table.rs"), abi_table(&bindings)).unwrap();
}

fn prepare(script: &Path) -> PathBuf {
    let output = Command::new("node")
        .arg(script)
        .arg(env::var("TARGET").unwrap())
        .stderr(std::process::Stdio::inherit())
        .output()
        .expect("running Node.js to prepare libghostty-vt");
    assert!(
        output.status.success(),
        "preparing libghostty-vt failed; see the messages above"
    );
    PathBuf::from(String::from_utf8(output.stdout).unwrap())
}

/// Terminal modes and style flags are function-like and cast macros, which
/// bindgen cannot evaluate, so their arguments are read from the same headers.
fn macro_constants(include: &Path) -> String {
    let modes = fs::read_to_string(include.join("ghostty/vt/modes.h")).unwrap();
    let style = fs::read_to_string(include.join("ghostty/vt/style.h")).unwrap();
    let mut source = String::new();
    for (name, rest) in defines(&modes, "GHOSTTY_MODE_") {
        let Some((value, ansi)) = rest
            .strip_prefix("(ghostty_mode_new(")
            .and_then(|rest| rest.split_once("))"))
            .and_then(|(arguments, _)| arguments.split_once(", "))
        else {
            continue;
        };
        // `ghostty_mode_new(value, ansi)`
        writeln!(
            source,
            "pub const GHOSTTY_MODE_{name}: u16 = ({value} & 0x7FFF) | (({ansi} as u16) << 15);"
        )
        .unwrap();
    }
    for (name, rest) in defines(&style, "GHOSTTY_STYLE_FLAG_") {
        let bit = rest
            .strip_prefix("((GhosttyStyleFlags)(1u << ")
            .and_then(|rest| rest.split_once("))"))
            .expect("unexpected style flag definition")
            .0;
        writeln!(
            source,
            "pub const GHOSTTY_STYLE_FLAG_{name}: u16 = 1 << {bit};"
        )
        .unwrap();
    }
    source
}

fn defines<'a>(header: &'a str, prefix: &'a str) -> impl Iterator<Item = (&'a str, &'a str)> {
    header.lines().filter_map(move |line| {
        let (name, rest) = line
            .strip_prefix("#define ")?
            .strip_prefix(prefix)?
            .split_once(' ')?;
        Some((name, rest.trim_start()))
    })
}

/// A table of what bindgen produced, for the test that compares it with
/// `ghostty_type_json()` from the linked library.
fn abi_table(bindings: &str) -> String {
    let file = syn::parse_file(bindings).expect("bindgen output parses");
    let mut types = String::new();
    let mut constants = String::new();
    for item in &file.items {
        match item {
            syn::Item::Struct(item) => {
                push_aggregate(&mut types, &item.ident, named(&item.fields));
            }
            syn::Item::Union(item) => {
                push_aggregate(&mut types, &item.ident, item.fields.named.iter());
            }
            syn::Item::Type(item) => push_aggregate(&mut types, &item.ident, [].into_iter()),
            syn::Item::Const(item) => {
                let name = item.ident.to_string();
                if name.starts_with("GHOSTTY_") && is_ghostty_type(&item.ty) {
                    writeln!(constants, "(\"{name}\", {name} as i128),").unwrap();
                }
            }
            _ => {}
        }
    }
    format!(
        "pub const TYPES: &[AbiType] = &[\n{types}];\n\
         pub const CONSTANTS: &[(&str, i128)] = &[\n{constants}];\n"
    )
}

fn named(fields: &syn::Fields) -> impl Iterator<Item = &syn::Field> {
    fields.iter().filter(|field| field.ident.is_some())
}

fn is_ghostty_type(ty: &syn::Type) -> bool {
    matches!(ty, syn::Type::Path(path)
        if path.path.segments.last().is_some_and(|last| last.ident.to_string().starts_with("Ghostty")))
}

fn push_aggregate<'a>(
    types: &mut String,
    ident: &syn::Ident,
    fields: impl Iterator<Item = &'a syn::Field>,
) {
    let name = ident.to_string();
    if !name.starts_with("Ghostty") {
        return;
    }
    let mut offsets = String::new();
    for field in fields {
        let field = field.ident.as_ref().unwrap().to_string();
        // Opaque handle bodies and bindgen padding are not part of the manifest.
        if field.starts_with('_') && field != "_padding" {
            continue;
        }
        write!(
            offsets,
            "(\"{field}\", std::mem::offset_of!({name}, {field})),"
        )
        .unwrap();
    }
    writeln!(
        types,
        "AbiType {{ name: \"{name}\", size: std::mem::size_of::<{name}>(), \
         align: std::mem::align_of::<{name}>(), fields: &[{offsets}] }},"
    )
    .unwrap();
}
