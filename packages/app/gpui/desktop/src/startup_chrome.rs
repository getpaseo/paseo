use std::path::{Path, PathBuf};

use gpui::WindowAppearance;
use react_native_gpui::InitialWindowAppearance;

pub const CHROME_FILE_NAME: &str = "window-chrome.json";

const SCHEMA_VERSION: u64 = 1;
const DEFAULT_DARK_BACKGROUND: u32 = 0xFF00_0000;
const DEFAULT_LIGHT_BACKGROUND: u32 = 0xFFFF_FFFF;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChromeAppearance {
    System,
    Dark,
    Light,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartupChromePreference {
    pub appearance: ChromeAppearance,
    pub background_color: Option<u32>,
    pub dark_background_color: Option<u32>,
    pub light_background_color: Option<u32>,
}

/// Resolves the app identifier the same way `DesktopAppConfig::from_env_with_defaults`
/// does so `main.rs` and `services.rs` always agree on the persistence directory.
pub fn resolve_app_id() -> String {
    let from_env = std::env::var("RN_GPUI_APP_ID").ok();
    resolve_app_id_from(from_env.as_deref(), env!("RN_GPUI_APP_ID"))
}

fn resolve_app_id_from(from_env: Option<&str>, default_app_id: &str) -> String {
    // Match `rn-gpui`'s `DesktopAppConfig::from_env_with_defaults` (`env_string`)
    // so `main.rs` and `services.rs` agree even when `RN_GPUI_APP_ID` is empty.
    from_env.unwrap_or(default_app_id).to_string()
}

/// Keeps the app identifier safe as a single path component on macOS, Linux, and Windows.
pub fn sanitise_app_id(id: &str) -> String {
    let cleaned = id
        .trim()
        .chars()
        .map(|character| match character {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0' => '-',
            other => other,
        })
        .collect::<String>()
        .trim_matches(|character| character == '.' || character == '-')
        .to_string();
    if cleaned.is_empty() {
        "paseo-gpui".to_string()
    } else {
        cleaned
    }
}

/// Single owner of the `window-chrome.json` path used by both `main.rs` and `services.rs`.
pub fn chrome_file_path() -> PathBuf {
    chrome_file_path_for(&resolve_app_id())
}

pub fn chrome_file_path_for(app_id: &str) -> PathBuf {
    chrome_file_path_in(
        data_dir_override().as_deref(),
        platform_data_dir().as_deref(),
        app_id,
    )
}

fn data_dir_override() -> Option<PathBuf> {
    std::env::var_os("RN_GPUI_APP_DATA_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
}

fn platform_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .filter(|home| !home.is_empty())
            .map(|home| PathBuf::from(home).join("Library/Application Support"))
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Per the XDG Base Directory Specification, ignore empty or relative values.
        std::env::var_os("XDG_DATA_HOME")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute())
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|home| !home.is_empty())
                    .map(|home| PathBuf::from(home).join(".local/share"))
            })
    }
}

fn chrome_file_path_in(
    override_dir: Option<&Path>,
    platform_base: Option<&Path>,
    app_id: &str,
) -> PathBuf {
    let base = override_dir
        .or(platform_base)
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    base.join(sanitise_app_id(app_id)).join(CHROME_FILE_NAME)
}

/// Parses `#RGB`, `#RRGGBB`, or `#RRGGBBAA` (with or without `#`) into `0xAARRGGBB`,
/// matching `HexColorSchema` and `processColor`.
pub fn parse_hex_color(input: &str) -> Option<u32> {
    let trimmed = input.trim();
    let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        3 => {
            let bytes = hex.as_bytes();
            let r = u8::from_str_radix(std::str::from_utf8(&bytes[0..1]).ok()?, 16).ok()?;
            let g = u8::from_str_radix(std::str::from_utf8(&bytes[1..2]).ok()?, 16).ok()?;
            let b = u8::from_str_radix(std::str::from_utf8(&bytes[2..3]).ok()?, 16).ok()?;
            let expand = |n: u8| u32::from((n << 4) | n);
            Some(0xFF00_0000 | (expand(r) << 16) | (expand(g) << 8) | expand(b))
        }
        6 => {
            let rgb = u32::from_str_radix(hex, 16).ok()?;
            Some(0xFF00_0000 | rgb)
        }
        8 => {
            let rgba = u32::from_str_radix(hex, 16).ok()?;
            let rgb = rgba >> 8;
            let alpha = rgba & 0xFF;
            Some((alpha << 24) | rgb)
        }
        _ => None,
    }
}

/// Parses persisted startup window chrome JSON. Returns `None` for corrupt JSON,
/// unsupported schema versions, or unknown appearance modes. Unknown extra fields
/// are ignored for forward compatibility.
pub fn parse_preference(json: &str) -> Option<StartupChromePreference> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let object = value.as_object()?;
    if let Some(version) = object.get("version") {
        if version.as_u64() != Some(SCHEMA_VERSION) {
            return None;
        }
    }
    let appearance = match object.get("appearance")?.as_str()? {
        "system" => ChromeAppearance::System,
        "dark" => ChromeAppearance::Dark,
        "light" => ChromeAppearance::Light,
        _ => return None,
    };
    let read_color = |key: &str| {
        object
            .get(key)
            .and_then(serde_json::Value::as_str)
            .and_then(parse_hex_color)
    };
    Some(StartupChromePreference {
        appearance,
        background_color: read_color("backgroundColor"),
        dark_background_color: read_color("darkBackgroundColor"),
        light_background_color: read_color("lightBackgroundColor"),
    })
}

pub fn resolve_initial_appearance(
    preference: Option<&StartupChromePreference>,
    os_appearance: WindowAppearance,
) -> InitialWindowAppearance {
    let is_os_dark = matches!(
        os_appearance,
        WindowAppearance::Dark | WindowAppearance::VibrantDark
    );
    let default_system_color = if is_os_dark {
        DEFAULT_DARK_BACKGROUND
    } else {
        DEFAULT_LIGHT_BACKGROUND
    };
    let Some(preference) = preference else {
        return InitialWindowAppearance {
            background_color: default_system_color,
            is_dark: None,
        };
    };
    match preference.appearance {
        ChromeAppearance::System => InitialWindowAppearance {
            background_color: if is_os_dark {
                preference
                    .dark_background_color
                    .unwrap_or(DEFAULT_DARK_BACKGROUND)
            } else {
                preference
                    .light_background_color
                    .unwrap_or(DEFAULT_LIGHT_BACKGROUND)
            },
            is_dark: None,
        },
        ChromeAppearance::Dark => InitialWindowAppearance {
            background_color: preference
                .background_color
                .unwrap_or(DEFAULT_DARK_BACKGROUND),
            is_dark: Some(true),
        },
        ChromeAppearance::Light => InitialWindowAppearance {
            background_color: preference
                .background_color
                .unwrap_or(DEFAULT_LIGHT_BACKGROUND),
            is_dark: Some(false),
        },
    }
}

pub fn load_initial_appearance(
    path: &Path,
    os_appearance: WindowAppearance,
) -> InitialWindowAppearance {
    let preference = std::fs::read_to_string(path)
        .ok()
        .and_then(|contents| parse_preference(&contents));
    resolve_initial_appearance(preference.as_ref(), os_appearance)
}

/// Validates and atomically persists startup window chrome JSON via temp file + rename.
pub fn save_startup_chrome(path: &Path, json: &str) -> std::io::Result<()> {
    if parse_preference(json).is_none() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Invalid startup window chrome payload",
        ));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name()
            .and_then(std::ffi::OsStr::to_str)
            .unwrap_or(CHROME_FILE_NAME),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    if let Err(error) = std::fs::write(&tmp_path, json) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(error);
    }
    if let Err(error) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "paseo-startup-chrome-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_defaults_to_system_black_and_white() {
        let dir = temp_dir("missing");
        let path = dir.join(CHROME_FILE_NAME);

        for dark_os in [WindowAppearance::Dark, WindowAppearance::VibrantDark] {
            assert_eq!(
                load_initial_appearance(&path, dark_os),
                InitialWindowAppearance {
                    background_color: 0xFF00_0000,
                    is_dark: None,
                }
            );
        }
        for light_os in [WindowAppearance::Light, WindowAppearance::VibrantLight] {
            assert_eq!(
                load_initial_appearance(&path, light_os),
                InitialWindowAppearance {
                    background_color: 0xFFFF_FFFF,
                    is_dark: None,
                }
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_light_on_dark_os_forces_white_and_light_chrome() {
        let pref = parse_preference(
            r##"{"version":1,"appearance":"light","backgroundColor":"#FFFFFF"}"##,
        )
        .unwrap();
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::Dark),
            InitialWindowAppearance {
                background_color: 0xFFFF_FFFF,
                is_dark: Some(false),
            }
        );
    }

    #[test]
    fn explicit_claude_theme_forces_tinted_dark_and_dark_chrome() {
        let pref = parse_preference(
            r##"{"version":1,"appearance":"dark","backgroundColor":"#1F1F1E","futureField":true}"##,
        )
        .unwrap();
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFF1F_1F1E,
                is_dark: Some(true),
            }
        );
    }

    #[test]
    fn system_mode_switches_between_dark_and_light_colors() {
        let pref = parse_preference(
            r##"{
                "version": 1,
                "appearance": "system",
                "backgroundColor": "#ffffff",
                "darkBackgroundColor": "#181B1A",
                "lightBackgroundColor": "#f4f5f6"
            }"##,
        )
        .unwrap();
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::Dark),
            InitialWindowAppearance {
                background_color: 0xFF18_1B1A,
                is_dark: None,
            }
        );
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::VibrantDark),
            InitialWindowAppearance {
                background_color: 0xFF18_1B1A,
                is_dark: None,
            }
        );
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFFF4_F5F6,
                is_dark: None,
            }
        );
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::VibrantLight),
            InitialWindowAppearance {
                background_color: 0xFFF4_F5F6,
                is_dark: None,
            }
        );
    }

    #[test]
    fn corrupt_json_and_unsupported_versions_fall_back_to_system_defaults() {
        let dir = temp_dir("corrupt");
        let path = dir.join(CHROME_FILE_NAME);
        std::fs::write(&path, "{not-valid-json").unwrap();
        assert_eq!(
            load_initial_appearance(&path, WindowAppearance::Dark),
            InitialWindowAppearance {
                background_color: 0xFF00_0000,
                is_dark: None,
            }
        );
        std::fs::write(
            &path,
            r##"{"version":99,"appearance":"light","backgroundColor":"#FFFFFF"}"##,
        )
        .unwrap();
        assert_eq!(
            load_initial_appearance(&path, WindowAppearance::Dark),
            InitialWindowAppearance {
                background_color: 0xFF00_0000,
                is_dark: None,
            }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hex_parser_supports_rgb_rrggbb_and_rrggbbaa_and_rejects_invalid_values() {
        assert_eq!(parse_hex_color("#fff"), Some(0xFFFF_FFFF));
        assert_eq!(parse_hex_color("#0A0"), Some(0xFF00_AA00));
        assert_eq!(parse_hex_color("#1f1f1e"), Some(0xFF1F_1F1E));
        assert_eq!(parse_hex_color("282c34"), Some(0xFF28_2C34));
        assert_eq!(parse_hex_color("#334455FF"), Some(0xFF33_4455));
        assert_eq!(parse_hex_color("#33445580"), Some(0x8033_4455));
        assert_eq!(parse_hex_color(""), None);
        assert_eq!(parse_hex_color("#12345"), None);
        assert_eq!(parse_hex_color("#1234567"), None);
        assert_eq!(parse_hex_color("#123456789"), None);
        assert_eq!(parse_hex_color("#+12345"), None);
        assert_eq!(parse_hex_color("rgb(0,0,0)"), None);

        let pref = parse_preference(
            r##"{"version":1,"appearance":"dark","backgroundColor":"not-a-color"}"##,
        )
        .unwrap();
        assert_eq!(
            resolve_initial_appearance(Some(&pref), WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFF00_0000,
                is_dark: Some(true),
            }
        );
    }

    #[test]
    fn save_and_reload_preserve_eight_digit_plugin_hex_colors() {
        let dir = temp_dir("hex8");
        let path = dir.join(CHROME_FILE_NAME);
        let payload = r##"{"version":1,"appearance":"dark","backgroundColor":"#334455FF"}"##;

        save_startup_chrome(&path, payload).unwrap();
        assert_eq!(
            load_initial_appearance(&path, WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFF33_4455,
                is_dark: Some(true),
            }
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_persists_valid_payload_and_rejects_invalid_without_overwriting() {
        let dir = temp_dir("save");
        let nested = dir.join("nested");
        let path = nested.join(CHROME_FILE_NAME);
        let payload = r##"{"version":1,"appearance":"dark","backgroundColor":"#1f1f1e"}"##;

        save_startup_chrome(&path, payload).unwrap();
        assert_eq!(
            load_initial_appearance(&path, WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFF1F_1F1E,
                is_dark: Some(true),
            }
        );

        let err = save_startup_chrome(&path, r#"{"version":1,"appearance":"sepia"}"#);
        assert!(err.is_err());
        // Original valid file remains untouched after rejected write and no temp file lingers.
        assert_eq!(
            load_initial_appearance(&path, WindowAppearance::Light),
            InitialWindowAppearance {
                background_color: 0xFF1F_1F1E,
                is_dark: Some(true),
            }
        );
        let entries: Vec<_> = std::fs::read_dir(&nested)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![CHROME_FILE_NAME]);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_resolution_uses_override_then_platform_base_and_sanitises_app_id() {
        assert_eq!(
            chrome_file_path_in(
                Some(Path::new("/srv/data")),
                Some(Path::new("/ignored")),
                "sh.paseo.gpui"
            ),
            PathBuf::from("/srv/data/sh.paseo.gpui/window-chrome.json")
        );
        assert_eq!(
            chrome_file_path_in(None, Some(Path::new("/home/u/.local/share")), "../escape"),
            PathBuf::from("/home/u/.local/share/escape/window-chrome.json")
        );
        assert_eq!(sanitise_app_id(" / "), "paseo-gpui");
        assert_eq!(resolve_app_id_from(None, "sh.paseo.gpui"), "sh.paseo.gpui");
        assert_eq!(resolve_app_id_from(Some(""), "sh.paseo.gpui"), "");
        assert_eq!(
            sanitise_app_id(&resolve_app_id_from(Some(""), "sh.paseo.gpui")),
            "paseo-gpui"
        );
        assert_eq!(
            resolve_app_id_from(Some("sh.paseo.dev"), "sh.paseo.gpui"),
            "sh.paseo.dev"
        );
    }
}
