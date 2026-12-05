import type { LucideIcon } from "lucide-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { LUCIDE_BASE_NAMES } from "./names";

type Catalog = Readonly<Record<string, unknown>>;

const ICON_NAMES = new Set(
  LUCIDE_BASE_NAMES.split(" ").flatMap((name) => [name, `${name}Icon`, `Lucide${name}`]),
);

let catalog: Catalog | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/**
 * Whether `name` is a Lucide icon. Answers from the name list, so a caller can reject or fall
 * back without loading the icons.
 */
export function isLucideIconName(name: string): boolean {
  return ICON_NAMES.has(name);
}

async function importCatalog(): Promise<void> {
  try {
    catalog = (await import("./catalog")).lucideIcons;
  } catch (error) {
    loading = null;
    console.warn("[Plugins] Lucide icons failed to load", error);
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

function getCatalog(): Catalog | null {
  return catalog;
}

/** The Lucide icon named `name`, or null while the catalog loads or when `name` is not an icon. */
export function useLucideIcon(name: string): LucideIcon | null {
  const loaded = useSyncExternalStore(subscribe, getCatalog, getCatalog);
  useEffect(() => {
    if (!loaded) loadCatalog();
  }, [loaded]);
  if (!loaded || !isLucideIconName(name)) return null;
  return loaded[name] as LucideIcon;
}
