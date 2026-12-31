import { createContext, useContext, useMemo, type ReactNode } from "react";
import { CHAT_OUTLINE_GUTTER_INSET } from "@/agent-stream/chat-outline/geometry";
import { resolveContentMaxWidth, useSettings } from "@/hooks/use-settings";
import { useSessionStore } from "@/stores/session-store";
import type {
  ChatColumnRailCssPadding,
  ChatColumnRailPadding,
  ChatOutlineRailState,
} from "./index";

interface ChatColumnRail {
  readonly outline: ChatOutlineRailState;
  readonly padding: ChatColumnRailPadding | undefined;
  readonly cssPadding?: ChatColumnRailCssPadding;
}

const DISABLED_CHAT_OUTLINE_RAIL: ChatOutlineRailState = Object.freeze({
  enabled: false,
  inset: 0,
});

const ChatColumnRailContext = createContext<ChatColumnRail>({
  outline: DISABLED_CHAT_OUTLINE_RAIL,
  padding: undefined,
});

/**
 * Whether this pane runs the chat outline and how wide a lane it reserves. The caller
 * measures the pane, because web and native layout report width differently.
 */
export function usePaneChatOutline(
  serverId: string,
  isPaneWideEnough: boolean,
): { outline: ChatOutlineRailState; contentMaxWidth: number | undefined } {
  const chatOutlineEnabled = useSettings((settings) => settings.chatOutlineEnabled);
  const contentMaxWidth = useSettings(resolveContentMaxWidth);
  const supportsChatOutline = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentTimelinePromptIndex === true,
  );
  const enabled = supportsChatOutline && chatOutlineEnabled;
  const inset = enabled && isPaneWideEnough ? CHAT_OUTLINE_GUTTER_INSET : 0;
  const outline = useMemo<ChatOutlineRailState>(
    () => (enabled ? { enabled, inset } : DISABLED_CHAT_OUTLINE_RAIL),
    [enabled, inset],
  );
  return { outline, contentMaxWidth };
}

export function ChatColumnRailProvider({
  outline,
  padding,
  cssPadding,
  children,
}: ChatColumnRail & { children: ReactNode }) {
  const rail = useMemo(() => ({ outline, padding, cssPadding }), [outline, padding, cssPadding]);
  return <ChatColumnRailContext.Provider value={rail}>{children}</ChatColumnRailContext.Provider>;
}

export function useChatOutlineRail(): ChatOutlineRailState {
  return useContext(ChatColumnRailContext).outline;
}

export function useChatColumnRailPadding(): ChatColumnRailPadding | undefined {
  return useContext(ChatColumnRailContext).padding;
}

export function useChatColumnRailCssPadding(): ChatColumnRailCssPadding | undefined {
  return useContext(ChatColumnRailContext).cssPadding;
}
