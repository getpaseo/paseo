import type { ReactNode } from "react";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { useRewindAgentMutation } from "@/components/rewind";

export type PromptActionsProps = Parameters<typeof useRewindAgentMutation>[0] & {
  message: string;
  capabilities?: AgentCapabilityFlags;
  children: ReactNode;
};

export function PromptActions({ children }: PromptActionsProps) {
  return children;
}
