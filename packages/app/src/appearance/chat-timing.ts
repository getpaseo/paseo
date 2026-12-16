import { createContext, useContext } from "react";
import type { AppSettings } from "@/hooks/use-settings";

export type ChatTiming = Pick<
  AppSettings,
  "promptTimestamp" | "agentCompletionTimestamp" | "agentExecutionDuration"
>;

export const ChatTimingContext = createContext<ChatTiming>({
  promptTimestamp: "hover",
  agentCompletionTimestamp: "hover",
  agentExecutionDuration: true,
});

export function useChatTiming() {
  return useContext(ChatTimingContext);
}
