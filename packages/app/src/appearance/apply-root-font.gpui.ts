interface GpuiDesktopFontModule {
  Desktop?: {
    setDefaultFontFamily?: (family: string) => void;
  };
}

// Bare platform default tokens mean "use the renderer's system UI font" (".SystemUIFont").
const BARE_DEFAULT_STACKS: ReadonlySet<string> = new Set(["normal", ".SystemUIFont"]);

function loadSetDefaultFontFamily(): ((family: string) => void) | null {
  try {
    // Only the GPUI Metro build installs `@react-native-gpui/core`, and loading
    // lazily avoids caching a null TurboModule handle before registration completes.
    const desktop = require("@react-native-gpui/core/desktop") as GpuiDesktopFontModule;
    const setter = desktop.Desktop?.setDefaultFontFamily;
    return typeof setter === "function" ? setter : null;
  } catch {
    return null;
  }
}

export function normalizeRootUiFontStack(uiFontStack: string): string {
  const trimmed = uiFontStack.trim();
  return BARE_DEFAULT_STACKS.has(trimmed) ? "" : trimmed;
}

export function applyRootUiFontWith(
  uiFontStack: string,
  setDefaultFontFamily: (family: string) => void,
): void {
  setDefaultFontFamily(normalizeRootUiFontStack(uiFontStack));
}

export function applyRootUiFont(uiFontStack: string): void {
  const setDefaultFontFamily = loadSetDefaultFontFamily();
  if (!setDefaultFontFamily) return;
  applyRootUiFontWith(uiFontStack, setDefaultFontFamily);
}
