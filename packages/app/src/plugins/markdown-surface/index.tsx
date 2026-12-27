import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import equal from "fast-deep-equal";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { UnistylesRuntime, withUnistyles } from "react-native-unistyles";
import {
  CodeFenceRegistryContext,
  createSurfaceCodeFenceRegistry,
  type CodeFenceRegistry,
} from "@/components/markdown/fence";
import {
  HostMarkdownMatchersContext,
  type HostMarkdownMatcherSet,
} from "@/components/markdown/host-matchers";
import { usePluginCodeBlockRegistry } from "../code-block-renderers/registry";
import { pluginThemeMapping } from "../item-host";
import { PluginMarkdownMatchers, usePluginMarkdownMatchers } from "../markdown-matchers";
import { pluginRegistry } from "../registry";
import { toPluginTheme } from "../theme";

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

function PluginThemeSync({
  theme,
  appliedTheme,
  onTheme,
}: {
  theme: PluginHostProps["theme"];
  appliedTheme: PluginHostProps["theme"];
  onTheme: (next: PluginHostProps["theme"]) => void;
}) {
  useEffect(() => {
    if (equal(appliedTheme, theme)) return;
    onTheme(theme);
  }, [appliedTheme, onTheme, theme]);
  return null;
}

const ThemedPluginThemeSync = withUnistyles(PluginThemeSync);

interface SurfaceBodyProps extends SurfacePlace {
  active: boolean;
  place: ActiveSurfacePlace;
  theme: PluginHostProps["theme"] | null;
  fallbackRegistry: CodeFenceRegistry;
  fallbackMatchers: HostMarkdownMatcherSet | null;
  children: ReactNode;
}

function SurfaceBody({
  serverId,
  workspaceId,
  agentId,
  active,
  place,
  theme,
  fallbackRegistry,
  fallbackMatchers,
  children,
}: SurfaceBodyProps) {
  const activeRegistry = usePluginCodeBlockRegistry({
    serverId,
    workspaceId,
    agentId,
    theme,
    enabled: active,
  });
  const activeMatchers = usePluginMarkdownMatchers({
    serverId,
    workspaceId,
    agentId,
    enabled: active,
  });
  const registry = activeRegistry ?? fallbackRegistry;
  const matchers = active ? activeMatchers : fallbackMatchers;

  return (
    <SurfacePlaceContext.Provider value={place}>
      <CodeFenceRegistryContext.Provider value={registry}>
        <HostMarkdownMatchersContext.Provider value={matchers}>
          {children}
        </HostMarkdownMatchersContext.Provider>
      </CodeFenceRegistryContext.Provider>
    </SurfacePlaceContext.Provider>
  );
}

const ThemedSurfaceBody = withUnistyles(SurfaceBody);

function DeferredSurfaceBody({
  serverId,
  workspaceId,
  agentId,
  active,
  place,
  fallbackRegistry,
  fallbackMatchers,
  children,
}: Omit<SurfaceBodyProps, "theme">) {
  const [syncedTheme, setSyncedTheme] = useState<PluginHostProps["theme"] | null>(null);

  useEffect(() => {
    if (!active && syncedTheme !== null) {
      setSyncedTheme(null);
    }
  }, [active, syncedTheme]);

  const effectiveTheme = useMemo(
    () => (active ? (syncedTheme ?? toPluginTheme(UnistylesRuntime.getTheme())) : null),
    [active, syncedTheme],
  );

  return (
    <>
      {active && effectiveTheme ? (
        <ThemedPluginThemeSync
          appliedTheme={effectiveTheme}
          onTheme={setSyncedTheme}
          uniProps={pluginThemeMapping}
        />
      ) : null}
      <SurfaceBody
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        active={active}
        place={place}
        theme={effectiveTheme}
        fallbackRegistry={fallbackRegistry}
        fallbackMatchers={fallbackMatchers}
      >
        {children}
      </SurfaceBody>
    </>
  );
}

/**
 * Lets the host's plugins draw the code blocks and match the text of the Markdown below. Markdown
 * with no surface around it has neither.
 *
 * Keeps `children` under a stable provider tree so installing the first markdown extension or
 * removing the last one never unmounts open panels.
 */
export function PluginMarkdownSurface({
  serverId,
  workspaceId,
  agentId,
  children,
}: PluginMarkdownSurfaceProps) {
  const around = useContext(SurfacePlaceContext);
  const inheritedRegistry = useContext(CodeFenceRegistryContext);
  const inheritedMatchers = useContext(HostMarkdownMatchersContext);
  const hasExtensions = useHasPluginMarkdownExtensions(serverId);

  const reusesOuter =
    around !== null &&
    around.hasExtensions === hasExtensions &&
    around.serverId === serverId &&
    around.workspaceId === workspaceId &&
    (!hasExtensions || around.agentId === agentId);
  const active = hasExtensions && !reusesOuter;
  // Lock wrapper shape for this surface instance so toggling extensions at runtime never
  // swaps the element wrapping `children` and unmounts open panels.
  const [usesDirectThemed] = useState(active);

  const ownPlace = useMemo<ActiveSurfacePlace>(
    () => ({ serverId, workspaceId, agentId, hasExtensions }),
    [serverId, workspaceId, agentId, hasExtensions],
  );
  const place = reusesOuter ? around : ownPlace;
  // An outer surface for another host may carry plugin renderers/matchers; reset to built-in
  // defaults whenever this surface does not reuse the outer one.
  const isolatesOuter = !reusesOuter && around?.hasExtensions === true;
  const fallbackRegistry = isolatesOuter ? EMPTY_CODE_FENCE_REGISTRY : inheritedRegistry;
  const fallbackMatchers = isolatesOuter ? null : inheritedMatchers;

  if (usesDirectThemed) {
    return (
      <ThemedSurfaceBody
        serverId={serverId}
        workspaceId={workspaceId}
        agentId={agentId}
        active={active}
        place={place}
        fallbackRegistry={fallbackRegistry}
        fallbackMatchers={fallbackMatchers}
        uniProps={pluginThemeMapping}
      >
        {children}
      </ThemedSurfaceBody>
    );
  }

  return (
    <DeferredSurfaceBody
      serverId={serverId}
      workspaceId={workspaceId}
      agentId={agentId}
      active={active}
      place={place}
      fallbackRegistry={fallbackRegistry}
      fallbackMatchers={fallbackMatchers}
    >
      {children}
    </DeferredSurfaceBody>
  );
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
