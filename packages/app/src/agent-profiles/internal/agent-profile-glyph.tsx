import { withUnistyles } from "react-native-unistyles";
import BookOpen from "lucide-react-native/icons/book-open";
import Boxes from "lucide-react-native/icons/boxes";
import Brain from "lucide-react-native/icons/brain";
import Bug from "lucide-react-native/icons/bug";
import Cloud from "lucide-react-native/icons/cloud";
import Code from "lucide-react-native/icons/code";
import Compass from "lucide-react-native/icons/compass";
import Cpu from "lucide-react-native/icons/cpu";
import Database from "lucide-react-native/icons/database";
import Eye from "lucide-react-native/icons/eye";
import Feather from "lucide-react-native/icons/feather";
import FileText from "lucide-react-native/icons/file-text";
import FlaskConical from "lucide-react-native/icons/flask-conical";
import GitBranch from "lucide-react-native/icons/git-branch";
import Globe from "lucide-react-native/icons/globe";
import Hammer from "lucide-react-native/icons/hammer";
import Layers from "lucide-react-native/icons/layers";
import Microscope from "lucide-react-native/icons/microscope";
import Package from "lucide-react-native/icons/package";
import Palette from "lucide-react-native/icons/palette";
import Pencil from "lucide-react-native/icons/pencil";
import Rocket from "lucide-react-native/icons/rocket";
import Search from "lucide-react-native/icons/search";
import Server from "lucide-react-native/icons/server";
import Shield from "lucide-react-native/icons/shield";
import Sparkles from "lucide-react-native/icons/sparkles";
import Star from "lucide-react-native/icons/star";
import Terminal from "lucide-react-native/icons/terminal";
import TestTube from "lucide-react-native/icons/test-tube";
import Wrench from "lucide-react-native/icons/wrench";
import { useProviderIcon } from "@/components/provider-icons";
import { identityForeground } from "@/styles/identity-colors";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  AGENT_PROFILE_COLORS,
  resolveAgentProfileColor,
  resolveAgentProfileIconKey,
  type AgentProfileColor,
  type AgentProfileIconKey,
} from "./profile-appearance";

/** Drawn when a profile names no icon, and as the "default" cell in the picker grid. */
const ThemedDefaultIcon = withUnistyles(Star);

/**
 * `withUnistyles` has to wrap each icon once at module scope, so the registry
 * stores the themed component rather than the raw lucide one.
 */
const THEMED_ICONS: Record<AgentProfileIconKey, typeof ThemedDefaultIcon> = {
  code: withUnistyles(Code),
  terminal: withUnistyles(Terminal),
  bug: withUnistyles(Bug),
  wrench: withUnistyles(Wrench),
  hammer: withUnistyles(Hammer),

  flask: withUnistyles(FlaskConical),
  testTube: withUnistyles(TestTube),
  microscope: withUnistyles(Microscope),
  search: withUnistyles(Search),
  eye: withUnistyles(Eye),

  palette: withUnistyles(Palette),
  feather: withUnistyles(Feather),
  pencil: withUnistyles(Pencil),
  fileText: withUnistyles(FileText),
  book: withUnistyles(BookOpen),

  rocket: withUnistyles(Rocket),
  package: withUnistyles(Package),
  boxes: withUnistyles(Boxes),
  server: withUnistyles(Server),
  database: withUnistyles(Database),

  cpu: withUnistyles(Cpu),
  cloud: withUnistyles(Cloud),
  globe: withUnistyles(Globe),
  gitBranch: withUnistyles(GitBranch),
  layers: withUnistyles(Layers),

  compass: withUnistyles(Compass),
  brain: withUnistyles(Brain),
  sparkles: withUnistyles(Sparkles),
  shield: withUnistyles(Shield),
};

const mutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const foregroundMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/**
 * One `uniProps` mapping per colour, built once. Building these inline would
 * hand `withUnistyles` a new function every render and defeat its tracking.
 */
const COLOR_MAPPINGS: Record<AgentProfileColor, (theme: Theme) => { color: string }> = (() => {
  const byColor = {} as Record<AgentProfileColor, (theme: Theme) => { color: string }>;
  for (const color of AGENT_PROFILE_COLORS) {
    byColor[color] =
      color === "none"
        ? mutedMapping
        : (theme: Theme) => ({ color: identityForeground(color, theme.colorScheme) });
  }
  return byColor;
})();

function resolveGlyphColorMapping(
  color: AgentProfileColor,
  tone: "foreground" | "muted",
): (theme: Theme) => { color: string } {
  if (color === "none" && tone === "foreground") {
    return foregroundMapping;
  }
  return COLOR_MAPPINGS[color];
}

export function agentProfileColorMapping(
  color: AgentProfileColor,
): (theme: Theme) => { color: string } {
  return COLOR_MAPPINGS[color];
}

function ProviderFallbackIcon({
  provider,
  serverId,
  size,
  strokeWidth,
  color = "",
}: {
  provider: string;
  serverId?: string | null;
  size: number;
  strokeWidth?: number;
  color?: string;
}) {
  const Icon = useProviderIcon(provider, serverId);
  return <Icon size={size} strokeWidth={strokeWidth} color={color} />;
}

const ThemedProviderFallbackIcon = withUnistyles(ProviderFallbackIcon);

/**
 * How a profile is drawn everywhere it appears — settings roster, model picker,
 * drawer/sheet header, and the picker grid's own cells. When no custom icon is
 * chosen and a provider is known, it falls back to that provider's mark instead
 * of repeating identical generic stars across every row.
 */
export function AgentProfileGlyph({
  icon,
  color,
  provider,
  serverId,
  size = ICON_SIZE.md,
  strokeWidth,
  tone = "muted",
}: {
  icon?: string | undefined;
  color?: string | undefined;
  provider?: string | undefined;
  serverId?: string | null | undefined;
  size?: number;
  strokeWidth?: number;
  tone?: "foreground" | "muted";
}) {
  const iconKey = resolveAgentProfileIconKey(icon);
  const mapping = resolveGlyphColorMapping(resolveAgentProfileColor(color), tone);
  if (iconKey) {
    const Icon = THEMED_ICONS[iconKey];
    return <Icon size={size} strokeWidth={strokeWidth} uniProps={mapping} />;
  }
  if (provider) {
    return (
      <ThemedProviderFallbackIcon
        provider={provider}
        serverId={serverId}
        size={size}
        strokeWidth={strokeWidth}
        uniProps={mapping}
      />
    );
  }
  return <ThemedDefaultIcon size={size} strokeWidth={strokeWidth} uniProps={mapping} />;
}
