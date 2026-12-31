import type { CSSProperties, ReactNode } from "react";
import type { DimensionValue } from "react-native";

export interface ChatColumnRailSurfaceProps {
  serverId: string;
  children: ReactNode;
}

export interface ChatOutlineRailState {
  /** Whether the chat outline feature is enabled for this pane (independent of pane width). */
  readonly enabled: boolean;
  /** Left gutter inset currently reserved for the outline rail (`0` or `44`). */
  readonly inset: number;
}

/**
 * Horizontal padding that keeps a chat surface (timeline, composer, track bar, callouts)
 * in the pane's shared column beside the outline lane. Put it last in the style list.
 */
export interface ChatColumnRailPadding {
  readonly paddingLeft: DimensionValue;
  readonly paddingRight: DimensionValue;
}

/** The same gutters as CSS, for the DOM elements a web surface renders itself. */
export type ChatColumnRailCssPadding = Pick<CSSProperties, "paddingLeft" | "paddingRight">;

const DISABLED_CHAT_OUTLINE_RAIL: ChatOutlineRailState = Object.freeze({
  enabled: false,
  inset: 0,
});

/** Whether this platform draws the chat outline at all, so its setting is worth offering. */
export const CHAT_OUTLINE_SUPPORTED: boolean = false;

/**
 * Native pass-through: the chat outline is a wide-layout pointer affordance, so native
 * renders no wrapper view, registers no subscriptions, and reserves no outline lane.
 */
export function ChatColumnRailSurface({ children }: ChatColumnRailSurfaceProps) {
  return children;
}

/** Chat outline state for this pane (always disabled with 0 inset on native). */
export function useChatOutlineRail(): ChatOutlineRailState {
  return DISABLED_CHAT_OUTLINE_RAIL;
}

/** `undefined` while no lane is reserved, so each surface keeps its own padding. */
export function useChatColumnRailPadding(): ChatColumnRailPadding | undefined {
  return undefined;
}

/** `undefined` without a DOM, and while no lane is reserved. */
export function useChatColumnRailCssPadding(): ChatColumnRailCssPadding | undefined {
  return undefined;
}
