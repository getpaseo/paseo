import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
import {
  CodeFenceRegistryContext,
  createSurfaceCodeFenceRegistry,
} from "@/components/markdown/fence";
import { HostMarkdownMatchersContext } from "@/components/markdown/host-matchers";
import { usePluginCodeBlockRegistry } from "../code-block-renderers/registry";
import { pluginThemeMapping } from "../item-host";
import { PluginMarkdownMatchers } from "../markdown-matchers";
import { pluginRegistry } from "../registry";

interface SurfacePlace {
  serverId: string;
  /** Set for Markdown shown in a workspace. */
  workspaceId?: string;
  /** Set, with `workspaceId`, for Markdown that belongs to an agent. */
  agentId?: string;
}

interface ActiveSurfacePlace extends SurfacePlace {
  /** Whether any installed plugin on `serverId` contributes code blocks or matchers. */
  hasExtensions: boolean;
}

/** Where the Markdown surface around is, or `null` outside one. */
const SurfacePlaceContext = createContext<ActiveSurfacePlace | null>(null);

const EMPTY_CODE_FENCE_REGISTRY = createSurfaceCodeFenceRegistry();

function hasPluginMarkdownExtensions(serverId: string): boolean {
  for (const plugin of pluginRegistry.getSnapshot()) {
    if (
      plugin.serverId === serverId &&
      (plugin.codeBlockRenderers.length > 0 || plugin.markdownMatchers.length > 0)
    ) {
      return true;
    }
  }
  return false;
}

function useHasPluginMarkdownExtensions(serverId: string): boolean {
  const getSnapshot = useCallback(() => hasPluginMarkdownExtensions(serverId), [serverId]);
  return useSyncExternalStore(pluginRegistry.subscribe, getSnapshot, getSnapshot);
}

type PluginMarkdownSurfaceProps = SurfacePlace & { children: ReactNode };

function Surface({
  theme,
  children,
  serverId,
  workspaceId,
  agentId,
}: PluginMarkdownSurfaceProps & { theme: PluginHostProps["theme"] }) {
  const place = useMemo<ActiveSurfacePlace>(
    () => ({ serverId, workspaceId, agentId, hasExtensions: true }),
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
export function PluginMarkdownSurface({
  serverId,
  workspaceId,
  agentId,
  children,
}: PluginMarkdownSurfaceProps) {
  const around = useContext(SurfacePlaceContext);
  const hasExtensions = useHasPluginMarkdownExtensions(serverId);
  const emptyPlace = useMemo<ActiveSurfacePlace>(
    () => ({ serverId, workspaceId, agentId, hasExtensions: false }),
    [serverId, workspaceId, agentId],
  );

  if (hasExtensions) {
    if (
      around?.hasExtensions &&
      around.serverId === serverId &&
      around.workspaceId === workspaceId &&
      around.agentId === agentId
    ) {
      return children;
    }
    return (
      <ThemedSurface
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        uniProps={pluginThemeMapping}
      >
        {children}
      </ThemedSurface>
    );
  }

  // An outer surface for another host may have plugin renderers/matchers; reset to built-in
  // defaults so they never leak into a host with no extensions.
  if (around?.hasExtensions) {
    return (
      <SurfacePlaceContext.Provider value={emptyPlace}>
        <CodeFenceRegistryContext.Provider value={EMPTY_CODE_FENCE_REGISTRY}>
          <HostMarkdownMatchersContext.Provider value={null}>
            {children}
          </HostMarkdownMatchersContext.Provider>
        </CodeFenceRegistryContext.Provider>
      </SurfacePlaceContext.Provider>
    );
  }

  // Surrounding surface already matches (serverId, workspaceId) with no plugin extensions.
  if (around && around.serverId === serverId && around.workspaceId === workspaceId) {
    return children;
  }

  return <SurfacePlaceContext.Provider value={emptyPlace}>{children}</SurfacePlaceContext.Provider>;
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
