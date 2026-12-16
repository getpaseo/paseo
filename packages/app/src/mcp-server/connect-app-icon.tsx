import type { ReactElement } from "react";
import Plug from "lucide-react-native/icons/plug";
import { StyleSheet } from "react-native-unistyles";
import { ACP_PROVIDER_ICON_SVGS } from "@/assets/acp-provider-icons";
import { ClaudeIcon } from "@/components/icons/claude-icon";
import { CodexIcon } from "@/components/icons/codex-icon";
import { HermesIcon } from "@/components/icons/hermes-icon";
import { OpenClawIcon } from "@/components/icons/openclaw-icon";
import { PokeIcon } from "@/components/icons/poke-icon";
import { SvgIcon } from "@/components/provider-icons";
import { ICON_SIZE, ICON_STROKE_WIDTH } from "@/styles/theme";
import type { ConnectAppId } from "./connect-apps";

interface GlyphProps {
  size: number;
  color: string;
}

function CursorGlyph({ size, color }: GlyphProps) {
  return <SvgIcon svg={ACP_PROVIDER_ICON_SVGS.cursor} size={size} color={color} />;
}

function GrokGlyph({ size, color }: GlyphProps) {
  return <SvgIcon svg={ACP_PROVIDER_ICON_SVGS.grok} size={size} color={color} />;
}

function OtherGlyph({ size, color }: GlyphProps) {
  return <Plug size={size} color={color} strokeWidth={ICON_STROKE_WIDTH} />;
}

// Apps from one maker share its mark: Claude and Claude Code, ChatGPT and Codex.
const GLYPHS = {
  claude: ClaudeIcon,
  "claude-code": ClaudeIcon,
  chatgpt: CodexIcon,
  codex: CodexIcon,
  cursor: CursorGlyph,
  grok: GrokGlyph,
  poke: PokeIcon,
  openclaw: OpenClawIcon,
  hermes: HermesIcon,
  other: OtherGlyph,
} satisfies Record<ConnectAppId, (props: GlyphProps) => ReactElement>;

/** The client's logo, for the leading slot of its row and its guide's header. */
export function ConnectAppIcon({ id, size = ICON_SIZE.md }: { id: ConnectAppId; size?: number }) {
  const Glyph = GLYPHS[id];
  return <Glyph size={size} color={styles.glyph.color} />;
}

const styles = StyleSheet.create((theme) => ({
  glyph: { color: theme.colors.foreground },
}));
