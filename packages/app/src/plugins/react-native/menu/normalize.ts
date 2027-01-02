import type { PluginIcon } from "@getpaseo/plugin/client";
import type { MenuEntry } from "@getpaseo/plugin/client/ui";
import { parsePluginIcon } from "../../icons";

const MAX_MENU_DEPTH = 10;

export type MenuActionHandler = () => void | Promise<void>;

export type NormalizedMenuEntry =
  | { kind: "separator"; id: string }
  | { kind: "label"; id: string; title: string }
  | {
      kind: "item";
      id: string;
      actionKey: string;
      title: string;
      icon?: PluginIcon;
      tone: "default" | "danger";
      checked?: boolean;
      disabled: boolean;
    }
  | {
      kind: "menu";
      id: string;
      pageId: string;
      title: string;
      icon?: PluginIcon;
      disabled: boolean;
      items: readonly NormalizedMenuEntry[];
    };

export interface NormalizedMenuSnapshot {
  entries: readonly NormalizedMenuEntry[];
  actions: ReadonlyMap<string, MenuActionHandler>;
}

export const EMPTY_MENU_SNAPSHOT: NormalizedMenuSnapshot = {
  entries: [],
  actions: new Map(),
};

/** Encodes a menu ID path into a unique, collision-free string key. */
export function encodeMenuPath(path: readonly string[]): string {
  return path.map((segment) => encodeURIComponent(segment)).join("/");
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeParseMenuIcon(owner: string, icon: unknown): PluginIcon | undefined {
  if (icon === undefined) return undefined;
  try {
    return parsePluginIcon(owner, icon as PluginIcon);
  } catch (error: unknown) {
    console.warn(`[Plugins] Skipping invalid menu icon for ${owner}:`, error);
    return undefined;
  }
}

function trimSeparators(entries: NormalizedMenuEntry[]): NormalizedMenuEntry[] {
  const result: NormalizedMenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "separator") {
      if (result.length === 0 || result.at(-1)?.kind === "separator") continue;
    }
    result.push(entry);
  }
  if (result.at(-1)?.kind === "separator") {
    result.pop();
  }
  return result;
}

interface NormalizeContext {
  path: readonly string[];
  depth: number;
  visited: Set<readonly unknown[]>;
  actions: Map<string, MenuActionHandler>;
}

function normalizeItemEntry(
  candidate: object,
  id: string,
  context: NormalizeContext,
): NormalizedMenuEntry | null {
  if (Reflect.get(candidate, "visible") === false) return null;
  const title = readTrimmedString(Reflect.get(candidate, "title"));
  const onPress = Reflect.get(candidate, "onPress");
  if (!title || typeof onPress !== "function") {
    console.warn(`[Plugins] Skipping malformed menu item "${id}"`);
    return null;
  }
  const rawTone = Reflect.get(candidate, "tone");
  const tone = rawTone === "danger" ? "danger" : "default";
  const rawChecked = Reflect.get(candidate, "checked");
  const checked = typeof rawChecked === "boolean" ? rawChecked : undefined;
  const disabled = Reflect.get(candidate, "disabled") === true;
  const icon = safeParseMenuIcon(`menu item "${id}"`, Reflect.get(candidate, "icon"));
  const actionKey = encodeMenuPath([...context.path, id]);

  context.actions.set(actionKey, onPress as MenuActionHandler);
  return {
    kind: "item",
    id,
    actionKey,
    title,
    icon,
    tone,
    checked,
    disabled,
  };
}

function normalizeSubmenuEntry(
  candidate: object,
  id: string,
  context: NormalizeContext,
): NormalizedMenuEntry | null {
  if (Reflect.get(candidate, "visible") === false) return null;
  const title = readTrimmedString(Reflect.get(candidate, "title"));
  const children = Reflect.get(candidate, "items");
  if (!title || !Array.isArray(children)) {
    console.warn(`[Plugins] Skipping malformed submenu "${id}"`);
    return null;
  }
  const nextPath = [...context.path, id];
  const nested = normalizeLevel(children, {
    ...context,
    path: nextPath,
    depth: context.depth + 1,
  });
  if (nested.length === 0) return null;
  const disabled = Reflect.get(candidate, "disabled") === true;
  const icon = safeParseMenuIcon(`submenu "${id}"`, Reflect.get(candidate, "icon"));
  return {
    kind: "menu",
    id,
    pageId: encodeMenuPath(nextPath),
    title,
    icon,
    disabled,
    items: nested,
  };
}

function normalizeEntry(
  candidate: object,
  id: string,
  context: NormalizeContext,
): NormalizedMenuEntry | null {
  const kind = Reflect.get(candidate, "kind");
  if (kind === "separator") return { kind: "separator", id };
  if (kind === "label") {
    const title = readTrimmedString(Reflect.get(candidate, "title"));
    if (!title) {
      console.warn(`[Plugins] Skipping menu label "${id}" with missing title`);
      return null;
    }
    return { kind: "label", id, title };
  }
  if (kind === "item") return normalizeItemEntry(candidate, id, context);
  if (kind === "menu") return normalizeSubmenuEntry(candidate, id, context);
  console.warn(`[Plugins] Skipping menu entry "${id}" with unsupported kind "${String(kind)}"`);
  return null;
}

function normalizeLevel(
  rawEntries: readonly unknown[],
  context: NormalizeContext,
): NormalizedMenuEntry[] {
  if (context.depth > MAX_MENU_DEPTH) {
    console.warn(`[Plugins] Skipping menu subtree past maximum depth (${MAX_MENU_DEPTH})`);
    return [];
  }
  if (context.visited.has(rawEntries)) {
    console.warn("[Plugins] Skipping cyclic menu items reference");
    return [];
  }
  context.visited.add(rawEntries);
  try {
    const seenIds = new Set<string>();
    const normalized: NormalizedMenuEntry[] = [];

    for (const candidate of rawEntries) {
      if (!candidate || typeof candidate !== "object") {
        console.warn("[Plugins] Skipping malformed menu entry: expected an object");
        continue;
      }
      const id = readTrimmedString(Reflect.get(candidate, "id"));
      if (!id) {
        console.warn("[Plugins] Skipping menu entry with missing or empty id");
        continue;
      }
      if (seenIds.has(id)) {
        console.warn(`[Plugins] Skipping duplicate menu entry id "${id}"`);
        continue;
      }
      seenIds.add(id);
      const entry = normalizeEntry(candidate, id, context);
      if (entry) normalized.push(entry);
    }

    return trimSeparators(normalized);
  } finally {
    context.visited.delete(rawEntries);
  }
}

/** Validates and normalizes plugin menu entries without throwing on malformed input. */
export function normalizeMenuEntries(rawEntries: readonly MenuEntry[]): NormalizedMenuSnapshot {
  if (!Array.isArray(rawEntries)) {
    console.warn("[Plugins] Menu items builder must return an array");
    return EMPTY_MENU_SNAPSHOT;
  }
  const actions = new Map<string, MenuActionHandler>();
  const entries = normalizeLevel(rawEntries, {
    path: [],
    depth: 0,
    visited: new Set(),
    actions,
  });
  if (entries.length === 0) return EMPTY_MENU_SNAPSHOT;
  return { entries, actions };
}

/** Evaluates a plugin's lazy items builder safely and normalizes its result. */
export function safeEvaluateMenuBuilder(
  builder: () => readonly MenuEntry[],
): NormalizedMenuSnapshot {
  if (typeof builder !== "function") {
    console.warn("[Plugins] Menu items prop must be a function");
    return EMPTY_MENU_SNAPSHOT;
  }
  try {
    return normalizeMenuEntries(builder());
  } catch (error: unknown) {
    console.warn("[Plugins] Menu items builder threw:", error);
    return EMPTY_MENU_SNAPSHOT;
  }
}
