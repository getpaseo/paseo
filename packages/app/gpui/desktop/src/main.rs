rn_gpui_module::include_specs!();

mod services;
mod startup_chrome;

fn main() {
    react_native_gpui::register_module(native_paseo_desktop_module::<services::PaseoDesktop>());
    rn_gpui_autolink::ensure_linked();
    // A debug build knows where its own bundle is; a release build does not, and
    // must not: the path would name the machine that built it. A packaged release
    // app resolves the bundle beside its executable instead.
    #[cfg(debug_assertions)]
    if std::env::var_os("RN_GPUI_BUNDLE").is_none() {
        std::env::set_var("RN_GPUI_BUNDLE", env!("RN_GPUI_DEFAULT_BUNDLE"));
    }
    let url_schemes = parse_url_schemes(env!("RN_GPUI_URL_SCHEMES"));
    let single_instance =
        should_enable_single_instance(std::env::var_os("RN_GPUI_TEST_DRIVER").as_deref());
    let config = react_native_gpui::DesktopAppConfig::from_env_with_defaults(
        env!("RN_GPUI_APP_NAME"),
        env!("RN_GPUI_APP_ID"),
    )
    .url_schemes(&url_schemes)
    .single_instance(single_instance)
    .js_engine("v8")
    // On macOS, disable GPUI canvas glyph dilation (matching Electron's
    // `-webkit-font-smoothing: antialiased`) without modifying `AppleFontSmoothing`
    // or thinning native AppKit menus; no-op on other platforms.
    .font_smoothing(false);
    let app_id = config.app_id.clone();
    let chrome_path = startup_chrome::chrome_file_path_for(&app_id);
    let config = config
        .initial_window_appearance(move |appearance| {
            startup_chrome::load_initial_appearance(&chrome_path, appearance)
        })
        .configure_window(move |options| {
        // GPUI window options are public: titlebar, resizability, display,
        // decorations, min size, and other native window behavior.
        options.is_resizable = true;
        options.app_id = Some(app_id);
        #[cfg(target_os = "linux")]
        {
            options.icon = linux_window_icon();
        }
    });

    react_native_gpui::run_with(config);
}

fn parse_url_schemes(raw: &str) -> Vec<&str> {
    raw.split(',')
        .map(str::trim)
        .filter(|scheme| !scheme.is_empty())
        .collect()
}

// Test-driver runs must not forward args into a live instance or collide on the
// single-instance socket/pipe, which rn-gpui keys by app_id in XDG_RUNTIME_DIR/TMPDIR.
fn should_enable_single_instance(test_driver_env: Option<&std::ffi::OsStr>) -> bool {
    !test_driver_env.is_some_and(|value| value != "0")
}

#[cfg(target_os = "linux")]
fn linux_window_icon() -> Option<std::sync::Arc<image::RgbaImage>> {
    const ICON_BYTES: &[u8] = include_bytes!("../../../../desktop/assets/128x128.png");
    let decoded = image::load_from_memory_with_format(ICON_BYTES, image::ImageFormat::Png).ok()?;
    Some(std::sync::Arc::new(decoded.to_rgba8()))
}

#[cfg(test)]
mod tests {
    use super::{parse_url_schemes, should_enable_single_instance};
    use std::ffi::OsStr;

    #[test]
    fn url_schemes_are_parsed_from_desktop_json_env() {
        assert_eq!(parse_url_schemes(""), Vec::<&str>::new());
        assert_eq!(parse_url_schemes("paseo"), vec!["paseo"]);
        assert_eq!(parse_url_schemes(" paseo , , custom "), vec!["paseo", "custom"]);
    }

    #[test]
    fn single_instance_is_disabled_only_when_test_driver_is_enabled() {
        assert!(should_enable_single_instance(None));
        assert!(should_enable_single_instance(Some(OsStr::new("0"))));
        assert!(!should_enable_single_instance(Some(OsStr::new("1"))));
        assert!(!should_enable_single_instance(Some(OsStr::new("true"))));
        assert!(!should_enable_single_instance(Some(OsStr::new(""))));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_window_icon_decodes_canonical_paseo_png() {
        let icon =
            super::linux_window_icon().expect("bundled Paseo Linux window icon should decode");
        assert_eq!(icon.dimensions(), (128, 128));
    }
}
