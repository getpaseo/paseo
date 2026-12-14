import type { PluginText } from "@getpaseo/plugin/client";
import type {
  PluginButton as SDKPluginButton,
  PluginButtonBehavior as SDKPluginButtonBehavior,
  PluginButtonIcon,
} from "@getpaseo/plugin/client";

type PluginButton = SDKPluginButton<PluginText>;
type PluginButtonBehavior = SDKPluginButtonBehavior<PluginText>;

export interface ButtonValidation {
  /** Returns the normalized icon, or throws naming why the icon is unusable. */
  parseIcon(icon: PluginButtonIcon): PluginButtonIcon;
}

export function requireButtonId(value: string): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]*$/.test(value))
    throw new Error(`Invalid plugin button id: ${value}`);
  return value;
}

/** Submenu page IDs joined on `/` must encode segments so arbitrary menu IDs (e.g. `a/b`) stay unique. */
export function buttonPageId(key: number, path: readonly string[]): string {
  return ["plugin-button", String(key), ...path.map((segment) => encodeURIComponent(segment))].join(
    "/",
  );
}

function requireMenuEntryId(value: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid plugin button menu item id: ${String(value)}`);
  }
  const id = value.trim();
  if (!id) throw new Error(`Invalid plugin button menu item id: ${value}`);
  return id;
}

function optionalBoolean(value: boolean | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean")
    throw new Error("Plugin button visibility and disabled state must be booleans");
  return value;
}

function requireText(
  value: PluginText,
  field: string,
  resolve: (text: PluginText) => string,
): string {
  value = resolve(value);
  if (typeof value !== "string" || !value.trim()) throw new Error(`Plugin button needs ${field}`);
  return value.trim();
}

function isComponent(value: unknown): boolean {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function validatePopover(
  behavior: Extract<PluginButtonBehavior, { kind: "popover" }>,
): Extract<PluginButtonBehavior, { kind: "popover" }> {
  if (!isComponent(behavior.Content)) throw new Error("Plugin button popover needs Content");
  const { width } = behavior;
  const isPositiveWidth = typeof width === "number" && Number.isFinite(width) && width > 0;
  if (width !== undefined && !isPositiveWidth)
    throw new Error("Plugin button popover width must be a positive number");
  if (behavior.sheetTitle !== undefined && behavior.sheetTitle !== false)
    throw new Error("Plugin button popover sheetTitle can only be false");
  return { ...behavior };
}

function validateBehavior(
  behavior: PluginButtonBehavior,
  validation: ButtonValidation,
  resolve: (text: PluginText) => string,
): ResolvedPluginButtonBehavior | null {
  if (!behavior || typeof behavior !== "object") {
    throw new Error("Invalid plugin button behavior");
  }
  switch (behavior.kind) {
    case "action":
      if (typeof behavior.onPress !== "function")
        throw new Error("Plugin button action needs onPress");
      return { ...behavior };
    case "popover":
      return validatePopover(behavior);
    case "menu": {
      const ids = new Set<string>();
      const items: ResolvedPluginButtonMenuEntry[] = [];
      for (const item of behavior.items) {
        if (!item || typeof item !== "object") {
          throw new Error("Invalid plugin button menu entry");
        }
        const id = requireMenuEntryId(item.id);
        if (ids.has(id)) throw new Error(`Duplicate plugin button menu item: ${id}`);
        ids.add(id);
        if (item.kind === "separator") {
          items.push({ ...item, id });
          continue;
        }
        if (item.kind !== "item") {
          const itemKind = Reflect.get(item, "kind");
          if (typeof itemKind === "string") {
            console.warn(
              `[Plugins] Skipping plugin button menu entry ${id}: unsupported kind "${itemKind}"`,
            );
            continue;
          }
          throw new Error("Invalid plugin button menu entry");
        }
        const resolvedBehavior = validateBehavior(item.behavior, validation, resolve);
        if (!resolvedBehavior) {
          console.warn(
            `[Plugins] Skipping plugin button menu item ${id}: unsupported behavior kind`,
          );
          continue;
        }
        items.push({
          ...item,
          id,
          icon: item.icon === undefined ? undefined : validation.parseIcon(item.icon),
          title: requireText(item.title, "menu item title", resolve),
          visible: optionalBoolean(item.visible, true),
          disabled: optionalBoolean(item.disabled, false),
          behavior: resolvedBehavior,
        });
      }
      return { kind: "menu", items };
    }
    default: {
      const behaviorKind = Reflect.get(behavior, "kind");
      if (typeof behaviorKind === "string") {
        console.warn(
          `[Plugins] Skipping plugin button: unsupported behavior kind "${behaviorKind}"`,
        );
        return null;
      }
      throw new Error("Invalid plugin button behavior");
    }
  }
}

export type ResolvedPluginButtonBehavior =
  | Exclude<PluginButtonBehavior, { kind: "menu" }>
  | { kind: "menu"; items: readonly ResolvedPluginButtonMenuEntry[] };
export type ResolvedPluginButtonMenuEntry =
  | { kind: "separator"; id: string }
  | {
      kind: "item";
      id: string;
      title: string;
      icon?: PluginButtonIcon;
      visible?: boolean;
      disabled?: boolean;
      behavior: ResolvedPluginButtonBehavior;
    };
export type ResolvedPluginButton = Omit<PluginButton, "title" | "label" | "behavior"> & {
  title: string;
  visible: boolean;
  disabled: boolean;
  label: string | undefined;
  behavior: ResolvedPluginButtonBehavior;
};

export function validateButton(
  button: PluginButton,
  validation: ButtonValidation,
  resolve: (text: PluginText) => string,
): ResolvedPluginButton | null {
  const behavior = validateBehavior(button.behavior, validation, resolve);
  if (!behavior) return null;
  return {
    ...button,
    icon: validation.parseIcon(button.icon),
    title: requireText(button.title, "title", resolve),
    label: button.label === undefined ? undefined : requireText(button.label, "label", resolve),
    visible: optionalBoolean(button.visible, true),
    disabled: optionalBoolean(button.disabled, false),
    behavior,
  };
}
