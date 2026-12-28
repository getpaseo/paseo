use std::path::{Path, PathBuf};
use std::{env, fs};

const SPECS: [&str; 2] = [
    "NativeGhosttyTerminal.ts",
    "GhosttyTerminalViewNativeComponent.ts",
];

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let app_modules = manifest.join("../../app/gpui/node_modules");
    let specs = PathBuf::from(env::var("OUT_DIR").unwrap()).join("specs");

    // This crate is outside the GPUI app, so Node cannot find the code generator
    // by walking up from here.
    env::set_var("NODE_PATH", &app_modules);
    // The generator takes `@react-native/codegen` from above each spec, where the
    // repository root has one too old for `ArrayBuffer`. Links in OUT_DIR put the
    // app's copy above the specs instead.
    fs::create_dir_all(&specs).unwrap();
    link(&app_modules, &specs.join("node_modules"));
    link(&manifest.join("../src"), &specs.join("src"));
    let paths = SPECS.map(|spec| specs.join("src").join(spec).display().to_string());
    rn_gpui_module_build::generate(&paths.each_ref().map(String::as_str));

    // Test binaries load the React Native runtime's shared libraries.
    println!("cargo:rerun-if-env-changed=DEP_RN_GPUI_RUNTIME_RPATHS");
    let rpaths = env::var("DEP_RN_GPUI_RUNTIME_RPATHS").unwrap_or_default();
    for dir in rpaths.split('|').filter(|dir| !dir.is_empty()) {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{dir}");
    }
}

fn link(target: &Path, at: &Path) {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as symlink;

    if fs::read_link(at).is_ok_and(|existing| existing == target) {
        return;
    }
    let _ = fs::remove_file(at);
    symlink(target, at).unwrap_or_else(|error| panic!("linking {}: {error}", at.display()));
}
