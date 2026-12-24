import {
  BUILTIN_PROVIDER_ICON_NAMES,
  KNOWN_PROVIDER_ICON_NAMES,
} from "@getpaseo/protocol/provider-icon-names";

export type ProviderIconName =
  | { kind: "builtin"; id: string }
  | { kind: "catalog"; id: string }
  | { kind: "svg"; svg: string }
  | { kind: "bot" };

const BUILTIN_PROVIDER_IDS = new Set(BUILTIN_PROVIDER_ICON_NAMES);
const KNOWN_PROVIDER_IDS = new Set(KNOWN_PROVIDER_ICON_NAMES);
const DSH_ICON_ALIASES = new Set(["dsh-acp", "deepseek-harness", "deepseek-harness-acp"]);

export function resolveProviderIconName(provider: string, iconSvg?: string): ProviderIconName {
  if (iconSvg) {
    return { kind: "svg", svg: iconSvg };
  }
  if (BUILTIN_PROVIDER_IDS.has(provider)) {
    return { kind: "builtin", id: provider };
  }
  if (KNOWN_PROVIDER_IDS.has(provider)) {
    return { kind: "catalog", id: provider };
  }
  if (DSH_ICON_ALIASES.has(provider)) {
    return { kind: "builtin", id: "dsh" };
  }
  return { kind: "bot" };
}
