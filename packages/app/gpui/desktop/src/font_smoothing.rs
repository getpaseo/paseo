//! Matches Electron's `-webkit-font-smoothing: antialiased` (set on `body` in
//! `packages/app/public/index.html`).
//!
//! `gpui_apple` brightens light-on-dark glyph edges with a Skia luminance curve
//! unless the app's `AppleFontSmoothing` preference is `0`, which makes dark
//! themes look heavier than Electron. It reads that preference once, on the
//! first glyph it draws, so [`antialiased`] must run before the GPUI app does.
//!
//! The value is always forced rather than left to the user's system setting:
//! Electron ignores that setting too, and a stale value cannot stick.

use core_foundation::{base::TCFType, number::CFNumber, string::CFString};
use core_foundation_sys::preferences::{
    kCFPreferencesCurrentApplication, CFPreferencesCopyAppValue, CFPreferencesSetAppValue,
};

const KEY: &str = "AppleFontSmoothing";

/// Sets `AppleFontSmoothing` to `0` for this app.
pub fn antialiased() {
    let key = CFString::new(KEY);
    let value = CFNumber::from(0i32);
    unsafe {
        CFPreferencesSetAppValue(
            key.as_concrete_TypeRef(),
            value.as_CFTypeRef(),
            kCFPreferencesCurrentApplication,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app_value() -> Option<i64> {
        let key = CFString::new(KEY);
        let value = unsafe {
            CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), kCFPreferencesCurrentApplication)
        };
        if value.is_null() {
            return None;
        }
        unsafe { core_foundation::base::CFType::wrap_under_create_rule(value) }
            .downcast_into::<CFNumber>()?
            .to_i64()
    }

    #[test]
    fn antialiased_makes_gpui_apple_skip_its_glyph_dilation() {
        // gpui_apple treats exactly an explicit 0 as "font smoothing disabled".
        let stale = CFNumber::from(3i32);
        let key = CFString::new(KEY);
        unsafe {
            CFPreferencesSetAppValue(
                key.as_concrete_TypeRef(),
                stale.as_CFTypeRef(),
                kCFPreferencesCurrentApplication,
            );
        }
        assert_eq!(app_value(), Some(3));

        antialiased();

        assert_eq!(app_value(), Some(0));
    }
}
