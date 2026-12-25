import { createContext, useCallback, useContext, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
import { CodeFenceRegistryContext } from "@/components/markdown/fence";
import { pluginThemeMapping } from "../item-host";
import { usePluginCodeBlockRegistry } from "./registry";

/** The host of the Markdown surface around, or `undefined` outside one. */
const SurfaceServerIdContext = createContext<string | undefined>(undefined);

interface PluginCodeBlockSurfaceProps {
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
}: PluginCodeBlockSurfaceProps & { theme: PluginHostProps["theme"] }) {
  const registry = usePluginCodeBlockRegistry({ ...place, theme });
  return (
    <SurfaceServerIdContext.Provider value={place.serverId}>
      <CodeFenceRegistryContext.Provider value={registry}>
        {children}
      </CodeFenceRegistryContext.Provider>
    </SurfaceServerIdContext.Provider>
  );
}

const ThemedSurface = withUnistyles(Surface);

/**
 * Lets the host's plugins draw the code blocks of the Markdown below. Markdown with no surface
 * around it keeps the built-in renderers only.
 */
export function PluginCodeBlockSurface(props: PluginCodeBlockSurfaceProps) {
  return <ThemedSurface {...props} uniProps={pluginThemeMapping} />;
}

/** A host-wide surface, unless one of this host's surfaces is already around. */
export function PluginCodeBlockFallbackSurface({
  serverId,
  children,
}: {
  serverId: string;
  children: ReactNode;
}) {
  if (useContext(SurfaceServerIdContext) === serverId) return children;
  return <PluginCodeBlockSurface serverId={serverId}>{children}</PluginCodeBlockSurface>;
}

/** Rebuilds the surrounding surface across React Native portals. */
export function usePluginCodeBlockSurfaceBridge() {
  const serverId = useContext(SurfaceServerIdContext);
  const registry = useContext(CodeFenceRegistryContext);
  return useCallback(
    (children: ReactNode) => (
      <SurfaceServerIdContext.Provider value={serverId}>
        <CodeFenceRegistryContext.Provider value={registry}>
          {children}
        </CodeFenceRegistryContext.Provider>
      </SurfaceServerIdContext.Provider>
    ),
    [serverId, registry],
  );
}
