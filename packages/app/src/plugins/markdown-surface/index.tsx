import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
import { CodeFenceRegistryContext } from "@/components/markdown/fence";
import { HostMarkdownMatchersContext } from "@/components/markdown/host-matchers";
import { usePluginCodeBlockRegistry } from "../code-block-renderers/registry";
import { pluginThemeMapping } from "../item-host";
import { PluginMarkdownMatchers } from "../markdown-matchers";

interface SurfacePlace {
  serverId: string;
  /** Set for Markdown shown in a workspace. */
  workspaceId?: string;
  /** Set, with `workspaceId`, for Markdown that belongs to an agent. */
  agentId?: string;
}

/** Where the Markdown surface around is, or `null` outside one. */
const SurfacePlaceContext = createContext<SurfacePlace | null>(null);

type PluginMarkdownSurfaceProps = SurfacePlace & { children: ReactNode };

function Surface({
  theme,
  children,
  serverId,
  workspaceId,
  agentId,
}: PluginMarkdownSurfaceProps & { theme: PluginHostProps["theme"] }) {
  const place = useMemo(
    () => ({ serverId, workspaceId, agentId }),
    [serverId, workspaceId, agentId],
  );
  const registry = usePluginCodeBlockRegistry({ ...place, theme });
  return (
    <SurfacePlaceContext.Provider value={place}>
      <CodeFenceRegistryContext.Provider value={registry}>
        <PluginMarkdownMatchers {...place}>{children}</PluginMarkdownMatchers>
      </CodeFenceRegistryContext.Provider>
    </SurfacePlaceContext.Provider>
  );
}

const ThemedSurface = withUnistyles(Surface);

/**
 * Lets the host's plugins draw the code blocks and match the text of the Markdown below. Markdown
 * with no surface around it has neither.
 */
export function PluginMarkdownSurface(props: PluginMarkdownSurfaceProps) {
  return <ThemedSurface {...props} uniProps={pluginThemeMapping} />;
}

/** A host-wide surface, unless one of this host's surfaces is already around. */
export function PluginMarkdownFallbackSurface({
  serverId,
  children,
}: {
  serverId: string;
  children: ReactNode;
}) {
  if (useContext(SurfacePlaceContext)?.serverId === serverId) return children;
  return <PluginMarkdownSurface serverId={serverId}>{children}</PluginMarkdownSurface>;
}

/**
 * Matches the Markdown below as part of a named workspace, whatever is around it. An agent around it
 * comes along only on the same host; one of another workspace is dropped when pressed.
 */
export function PluginMarkdownWorkspaceMatchers({
  serverId,
  workspaceId,
  children,
}: {
  serverId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const around = useContext(SurfacePlaceContext);
  const agentId = around?.serverId === serverId ? around.agentId : undefined;
  return (
    <PluginMarkdownMatchers serverId={serverId} workspaceId={workspaceId} agentId={agentId}>
      {children}
    </PluginMarkdownMatchers>
  );
}

/** Rebuilds the surrounding surface across React Native portals. */
export function usePluginMarkdownSurfaceBridge() {
  const place = useContext(SurfacePlaceContext);
  const registry = useContext(CodeFenceRegistryContext);
  const matchers = useContext(HostMarkdownMatchersContext);
  return useCallback(
    (children: ReactNode) => (
      <SurfacePlaceContext.Provider value={place}>
        <CodeFenceRegistryContext.Provider value={registry}>
          <HostMarkdownMatchersContext.Provider value={matchers}>
            {children}
          </HostMarkdownMatchersContext.Provider>
        </CodeFenceRegistryContext.Provider>
      </SurfacePlaceContext.Provider>
    ),
    [place, registry, matchers],
  );
}
