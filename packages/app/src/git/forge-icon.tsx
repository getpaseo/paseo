/**
 * Brand marks are SVG React components, so they cannot travel over the wire as
 * a string. This file derives icon and brand-color lookup tables from
 * CLIENT_FORGE_VIEW_MODULES; a new forge ships an icon component in the client
 * bundle and references it from its view module. Unknown icon kinds fall back to
 * a generic pull-request glyph.
 */
import { withUnistyles } from "react-native-unistyles";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import {
  type ForgeBrandColor,
  type ForgeIconColorMapping,
  type ForgeIconComponent,
  type ForgeIconProps,
} from "@/git/client-forge-module";
import { CLIENT_FORGE_VIEW_MODULES } from "@/git/forges/view";
import { SvgPathIcon } from "@/components/icons/svg-path-icon";
import {
  BUILTIN_CLIENT_FORGE_HOST,
  type ClientForgeHostSnapshot,
} from "@/git/client-forge-registry";
import type { PluginForgeSvgPathIcon } from "@getpaseo/plugin";

const FORGE_ICON_BY_KIND = new Map(
  CLIENT_FORGE_VIEW_MODULES.map((module) => [module.id, module.icon]),
);

const pluginIconComponents = new WeakMap<PluginForgeSvgPathIcon, ForgeIconComponent>();
const pluginBrandColorMappings = new WeakMap<ForgeBrandColor, ForgeIconColorMapping>();

function memoizeWeak<K extends object, V>(map: WeakMap<K, V>, key: K, create: (k: K) => V): V {
  const existing = map.get(key);
  if (existing) return existing;
  const value = create(key);
  map.set(key, value);
  return value;
}

export function getForgeIconComponent(
  iconKind: string,
  host: ClientForgeHostSnapshot = BUILTIN_CLIENT_FORGE_HOST,
): ForgeIconComponent {
  const pluginIcon = host.pluginViewsById.get(iconKind)?.icon;
  return pluginIcon
    ? memoizeWeak(pluginIconComponents, pluginIcon, (icon) => {
        const viewBox = icon.viewBox.join(" ");
        return (props: { size?: number; color?: string }) => (
          <SvgPathIcon {...props} viewBox={viewBox} path={icon.path} />
        );
      })
    : (FORGE_ICON_BY_KIND.get(iconKind) ?? GitPullRequest);
}

const THEMED_ICON_BY_KIND = Object.fromEntries(
  CLIENT_FORGE_VIEW_MODULES.map((module) => [module.id, withUnistyles(module.icon)]),
);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedPluginForgeIconRenderer = withUnistyles(
  ({ icon, ...props }: ForgeIconProps & { icon: PluginForgeSvgPathIcon }) => (
    <SvgPathIcon {...props} viewBox={icon.viewBox.join(" ")} path={icon.path} />
  ),
);

/** Theme-driven color mapping, e.g. `(theme) => ({ color: theme.colors.foregroundMuted })`. */
export type { ForgeIconColorMapping };

function brandColorMapping(colors: ForgeBrandColor): ForgeIconColorMapping {
  return (theme) => ({ color: theme.colorScheme === "light" ? colors.light : colors.dark });
}

const BRAND_COLOR_MAPPING_BY_KIND = new Map(
  CLIENT_FORGE_VIEW_MODULES.flatMap((module) =>
    module.brandColor ? [[module.id, brandColorMapping(module.brandColor)] as const] : [],
  ),
);

/**
 * The forge's brand color mapping, or null for forges with no dedicated brand
 * color (github renders in a neutral tone; an unknown forge has none). Call
 * sites pair this with {@link ForgeBrandIcon}: use it to tint the icon, or to
 * decide whether to show a brand badge at all.
 */
export function getForgeBrandColorMapping(
  iconKind: string,
  host: ClientForgeHostSnapshot = BUILTIN_CLIENT_FORGE_HOST,
): ForgeIconColorMapping | null {
  const pluginColor = host.pluginViewsById.get(iconKind)?.brandColor;
  return pluginColor
    ? memoizeWeak(pluginBrandColorMappings, pluginColor, brandColorMapping)
    : (BRAND_COLOR_MAPPING_BY_KIND.get(iconKind) ?? null);
}

/**
 * Themed brand icon for an `iconKind`, for call sites that color via a unistyles
 * mapping. Falls back to a generic pull-request glyph for unknown forges.
 */
export function ForgeBrandIcon({
  iconKind,
  size,
  uniProps,
  host = BUILTIN_CLIENT_FORGE_HOST,
}: {
  iconKind: string;
  size: number;
  uniProps: ForgeIconColorMapping;
  host?: ClientForgeHostSnapshot;
}) {
  const pluginIcon = host.pluginViewsById.get(iconKind)?.icon;
  if (pluginIcon) {
    return <ThemedPluginForgeIconRenderer icon={pluginIcon} size={size} uniProps={uniProps} />;
  }
  const ThemedIcon = THEMED_ICON_BY_KIND[iconKind] ?? ThemedGitPullRequest;
  return <ThemedIcon size={size} uniProps={uniProps} />;
}
