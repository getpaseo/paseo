import type { AgentChatProps, ProviderSubagentChatProps } from "@getpaseo/plugin/client/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { useMemo } from "react";
import type { EmbeddedComposer } from "@/agent-embed";
import { queryClient } from "@/data/query-client";
import { FilePanelLoading } from "@/file-panels/loading";
import { createLazyPanel } from "@/panels/lazy-panel";
import { usePluginInstallationServerId } from "../installation-provider";

/**
 * The embed renders the agent tab's chain, composer included. The plugin runtime loads this
 * module with the host runtime, so a static import would put the whole chat surface in the host
 * runtime's import graph. Only the first chat of a session waits for it.
 */
const AgentEmbed = createLazyPanel(
  async () => (await import("@/agent-embed")).AgentEmbed,
  <FilePanelLoading />,
);

const ProviderSubagentEmbed = createLazyPanel(
  async () => (await import("@/agent-embed/provider-subagent")).ProviderSubagentEmbed,
  <FilePanelLoading />,
);

export function AgentChat({ agentId, hostId, composer, testID }: AgentChatProps) {
  const installationServerId = usePluginInstallationServerId();
  const serverId = hostId ?? installationServerId;
  const hasComposer = composer !== false;
  const inputMode = composer && composer.controls === "none" ? "message" : "chat";
  const placeholder = composer ? composer.placeholder : undefined;
  const embedComposer = useMemo<EmbeddedComposer | null>(
    () => (hasComposer ? { inputMode, placeholder } : null),
    [hasComposer, inputMode, placeholder],
  );
  if (!serverId) {
    throw new Error("AgentChat needs a hostId outside a plugin surface");
  }

  // The embedded chat observes the same cache the host updates on daemon pushes.
  return (
    <QueryClientProvider client={queryClient}>
      <AgentEmbed serverId={serverId} agentId={agentId} composer={embedComposer} testID={testID} />
    </QueryClientProvider>
  );
}

export function ProviderSubagentChat({
  parentAgentId,
  subagentId,
  hostId,
  testID,
}: ProviderSubagentChatProps) {
  const installationServerId = usePluginInstallationServerId();
  const serverId = hostId ?? installationServerId;
  if (!serverId) {
    throw new Error("ProviderSubagentChat needs a hostId outside a plugin surface");
  }

  return (
    <QueryClientProvider client={queryClient}>
      <ProviderSubagentEmbed
        serverId={serverId}
        parentAgentId={parentAgentId}
        subagentId={subagentId}
        testID={testID}
      />
    </QueryClientProvider>
  );
}
