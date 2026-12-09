import { useCallback, useEffect, useSyncExternalStore } from "react";

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "paseo-theme";

export const THEME_COLOR_META: Record<Theme, string> = {
  dark: "#101615",
  light: "#ffffff",
};

const DARK_QUERY = "(prefers-color-scheme: dark)";
const listeners = new Set<() => void>();
let memoryTheme: Theme | null = null;

export function isTheme(value: unknown): value is Theme {
  return value === "light" || value === "dark";
}

/**
 * Inline `<head>` script that resolves the visitor's stored override or OS
 * `prefers-color-scheme` and writes `data-theme`, classes, `colorScheme`, and
 * `<meta name="theme-color">` synchronously before first paint.
 */
export function buildThemeInitScript(): string {
  return `(function(){var s=null;try{s=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});}catch(e){}try{var t=s==="light"||s==="dark"?s:(window.matchMedia(${JSON.stringify(DARK_QUERY)}).matches?"dark":"light");var r=document.documentElement;r.dataset.theme=t;r.classList.toggle("dark",t==="dark");r.classList.toggle("light",t==="light");r.style.colorScheme=t;var c=t==="dark"?${JSON.stringify(THEME_COLOR_META.dark)}:${JSON.stringify(THEME_COLOR_META.light)};var m=document.querySelector('meta[name="theme-color"]');if(!m&&document.head){m=document.createElement("meta");m.setAttribute("name","theme-color");document.head.appendChild(m);}if(m)m.setAttribute("content",c);}catch(e){}})();`;
}

export const THEME_INIT_SCRIPT = {
  __html: buildThemeInitScript(),
};

export function readStoredTheme(): Theme | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(value) ? value : memoryTheme;
  } catch {
    return memoryTheme;
  }
}

export function getSystemTheme(): Theme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

export function resolveTheme(): Theme {
  return readStoredTheme() ?? getSystemTheme();
}

export function applyThemeToDocument(theme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle("dark", theme === "dark");
  root.classList.toggle("light", theme === "light");
  root.style.colorScheme = theme;
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta && document.head) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
  }
  if (meta) {
    meta.setAttribute("content", THEME_COLOR_META[theme]);
  }
}

function notifyThemeListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setThemePreference(theme: Theme): void {
  memoryTheme = theme;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors (private browsing / restricted storage); memoryTheme still holds the override.
    }
  }
  applyThemeToDocument(theme);
  notifyThemeListeners();
}

export function toggleThemePreference(): Theme {
  const current: Theme =
    typeof document !== "undefined" && isTheme(document.documentElement.dataset.theme)
      ? document.documentElement.dataset.theme
      : resolveTheme();
  const next: Theme = current === "dark" ? "light" : "dark";
  setThemePreference(next);
  return next;
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getClientSnapshot(): Theme {
  if (typeof document !== "undefined" && isTheme(document.documentElement.dataset.theme)) {
    return document.documentElement.dataset.theme;
  }
  return resolveTheme();
}

function getServerSnapshot(): Theme {
  return "dark";
}

/**
 * Keeps the document theme in sync with OS `prefers-color-scheme` changes when
 * no explicit override is persisted, and syncs across tabs via `storage`.
 */
export function useThemeSync(): void {
  useEffect(() => {
    const sync = () => {
      const next = resolveTheme();
      applyThemeToDocument(next);
      notifyThemeListeners();
    };

    sync();

    const media = typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : null;
    const onMediaChange = () => {
      if (readStoredTheme() === null) {
        sync();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        memoryTheme = null;
      }
      if (event.key === null || event.key === THEME_STORAGE_KEY) {
        sync();
      }
    };

    media?.addEventListener("change", onMediaChange);
    window.addEventListener("storage", onStorage);
    return () => {
      media?.removeEventListener("change", onMediaChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
}

export function useTheme(): {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => Theme;
} {
  const theme = useSyncExternalStore(subscribeTheme, getClientSnapshot, getServerSnapshot);
  const setTheme = useCallback((next: Theme) => setThemePreference(next), []);
  const toggleTheme = useCallback(() => toggleThemePreference(), []);
  return { theme, setTheme, toggleTheme };
}
