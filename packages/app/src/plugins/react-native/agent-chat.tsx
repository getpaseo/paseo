import type { AgentChatProps } from "@getpaseo/plugin/client/ui";
import { lazy, Suspense, useMemo } from "react";
import type { EmbeddedComposer } from "@/agent-embed";
import { FilePanelLoading } from "@/file-panels/loading";
import { usePluginInstallationServerId } from "../installation-provider";

/**
 * The embed renders the agent tab's chain, composer included. The plugin runtime loads this
 * module with the host runtime, so a static import would put the whole chat surface in the host
 * runtime's import graph. Only the first chat of a session waits for it.
 */
const AgentEmbed = lazy(async () => ({ default: (await import("@/agent-embed")).AgentEmbed }));

const LOADING = <FilePanelLoading />;

export function AgentChat({
  agentId,
  hostId,
  composer,
  renderPreviewHeader,
  testID,
}: AgentChatProps) {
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

  return (
    <Suspense fallback={LOADING}>
      <AgentEmbed
        serverId={serverId}
        agentId={agentId}
        composer={embedComposer}
        renderPreviewHeader={renderPreviewHeader}
        testID={testID}
      />
    </Suspense>
  );
}
