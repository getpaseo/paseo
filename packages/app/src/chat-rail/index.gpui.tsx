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

export const CHAT_OUTLINE_SUPPORTED: boolean = true;

export { MeasuredChatColumnRailSurface as ChatColumnRailSurface } from "./measured-surface";
