import { createContext, useCallback, useContext, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
import { CodeFenceRegistryContext } from "@/components/markdown/fence";
import { HostMarkdownMatchersContext } from "@/components/markdown/host-matchers";
import { usePluginCodeBlockRegistry } from "../code-block-renderers/registry";
import { pluginThemeMapping } from "../item-host";
import { PluginMarkdownMatchers } from "../markdown-matchers";

/** The host of the Markdown surface around, or `undefined` outside one. */
const SurfaceServerIdContext = createContext<string | undefined>(undefined);

interface PluginMarkdownSurfaceProps {
  serverId: string;
  /** Set for Markdown shown in a workspace. */
  workspaceId?: string;
  /** Set, with `workspaceId`, for Markdown that belongs to an agent. */
  agentId?: string;
  children: ReactNode;
}

function Surface({
  theme,
  children,
  ...place
}: PluginMarkdownSurfaceProps & { theme: PluginHostProps["theme"] }) {
  const registry = usePluginCodeBlockRegistry({ ...place, theme });
  return (
    <SurfaceServerIdContext.Provider value={place.serverId}>
      <CodeFenceRegistryContext.Provider value={registry}>
        <PluginMarkdownMatchers {...place}>{children}</PluginMarkdownMatchers>
      </CodeFenceRegistryContext.Provider>
    </SurfaceServerIdContext.Provider>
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
  if (useContext(SurfaceServerIdContext) === serverId) return children;
  return <PluginMarkdownSurface serverId={serverId}>{children}</PluginMarkdownSurface>;
}

/** Rebuilds the surrounding surface across React Native portals. */
export function usePluginMarkdownSurfaceBridge() {
  const serverId = useContext(SurfaceServerIdContext);
  const registry = useContext(CodeFenceRegistryContext);
  const matchers = useContext(HostMarkdownMatchersContext);
  return useCallback(
    (children: ReactNode) => (
      <SurfaceServerIdContext.Provider value={serverId}>
        <CodeFenceRegistryContext.Provider value={registry}>
          <HostMarkdownMatchersContext.Provider value={matchers}>
            {children}
          </HostMarkdownMatchersContext.Provider>
        </CodeFenceRegistryContext.Provider>
      </SurfaceServerIdContext.Provider>
    ),
    [serverId, registry, matchers],
  );
}
