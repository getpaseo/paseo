import type { LucideIcon } from "lucide-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { LUCIDE_BASE_NAMES } from "./names";

type CatalogLoader = (baseName: string) => LucideIcon | null;

const BASE_NAMES = new Set(LUCIDE_BASE_NAMES.split(" "));

function resolveBaseName(name: string): string | null {
  if (BASE_NAMES.has(name)) return name;
  if (name.endsWith("Icon")) {
    const stripped = name.slice(0, -4);
    if (BASE_NAMES.has(stripped)) return stripped;
  }
  if (name.startsWith("Lucide")) {
    const stripped = name.slice(6);
    if (BASE_NAMES.has(stripped)) return stripped;
  }
  return null;
}

// A failed download is retried while an icon is still waiting on it, for example after the
// connection returns.
const RETRY_MS = 5_000;

let catalogLoader: CatalogLoader | null = null;
let loading: Promise<void> | null = null;
const resolvedIcons = new Map<string, LucideIcon>();
const listeners = new Set<() => void>();

/**
 * Whether `name` is a Lucide icon. Answers from the name list, so a caller can reject or fall
 * back without loading the icons.
 */
export function isLucideIconName(name: string): boolean {
  return resolveBaseName(name) !== null;
}

async function importCatalog(): Promise<void> {
  try {
    catalogLoader = (await import("./catalog")).loadLucideIcon;
  } catch (error) {
    loading = null;
    console.warn("[Plugins] Lucide icons failed to load", error);
    setTimeout(() => {
      if (listeners.size > 0) loadCatalog();
    }, RETRY_MS);
    return;
  }
  for (const listener of listeners) listener();
}

function loadCatalog(): void {
  loading ??= importCatalog();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getCatalog(): CatalogLoader | null {
  return catalogLoader;
}

/** The Lucide icon named `name`, or null while the catalog loads or when `name` is not an icon. */
export function useLucideIcon(name: string): LucideIcon | null {
  const loader = useSyncExternalStore(subscribe, getCatalog, getCatalog);
  useEffect(() => {
    if (!loader) loadCatalog();
  }, [loader]);
  if (!loader) return null;
  const baseName = resolveBaseName(name);
  if (!baseName) return null;
  let icon = resolvedIcons.get(baseName);
  if (!icon) {
    icon = loader(baseName) ?? undefined;
    if (icon) resolvedIcons.set(baseName, icon);
  }
  return icon ?? null;
}
