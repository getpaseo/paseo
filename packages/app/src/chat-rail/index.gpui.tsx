import type { ChatColumnRailSurfaceProps } from "./index";
import { MeasuredChatColumnRailSurface } from "./measured-surface";

export type {
  ChatColumnRailCssPadding,
  ChatColumnRailPadding,
  ChatColumnRailSurfaceProps,
  ChatOutlineRailState,
} from "./index";
export {
  useChatColumnRailCssPadding,
  useChatColumnRailPadding,
  useChatOutlineRail,
} from "./rail-state";

// GPUI has no drawn rail yet, so reserving its lane would leave an empty gap.
export const CHAT_OUTLINE_SUPPORTED: boolean = false;

export function ChatColumnRailSurface(props: ChatColumnRailSurfaceProps) {
  if (!CHAT_OUTLINE_SUPPORTED) return props.children;
  return <MeasuredChatColumnRailSurface {...props} />;
}
