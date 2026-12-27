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
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { withUnistyles } from "react-native-unistyles";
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

interface ActiveExtensionsSnapshot {
  placeKey: string;
  registry: CodeFenceRegistry;
  matchers: HostMarkdownMatcherSet | null;
}

class SurfaceExtensionStore {
  private committed: ActiveExtensionsSnapshot | null = null;
  private seeded: ActiveExtensionsSnapshot | null = null;
  private readonly listeners = new Set<() => void>();

  private isSame(a: ActiveExtensionsSnapshot | null, b: ActiveExtensionsSnapshot | null): boolean {
    return (
      a === b ||
      (a !== null &&
        b !== null &&
        a.placeKey === b.placeKey &&
        a.registry === b.registry &&
        a.matchers === b.matchers)
    );
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Makes the latest value computed by the extension sibling visible in the same render pass. */
  seed(next: ActiveExtensionsSnapshot): void {
    if (this.isSame(this.seeded, next)) return;
    this.seeded = next;
  }

  getSnapshot(placeKey: string): ActiveExtensionsSnapshot | null {
    if (this.seeded?.placeKey === placeKey) return this.seeded;
    if (this.committed?.placeKey === placeKey) return this.committed;
    return null;
  }

  publish(next: ActiveExtensionsSnapshot | null): void {
    if (next === null) {
      this.seeded = null;
    } else if (!this.isSame(this.seeded, next)) {
      this.seeded = next;
    }
    if (this.isSame(this.committed, next)) return;
    this.committed = this.seeded;
    for (const listener of this.listeners) listener();
  }
}

/** Where the Markdown surface around is, or `null` outside one. */
const SurfacePlaceContext = createContext<ActiveSurfacePlace | null>(null);

const EMPTY_CODE_FENCE_REGISTRY = createSurfaceCodeFenceRegistry();
const NO_SUBSCRIBE = () => () => {};
const GET_NULL = () => null;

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

function MatcherCollector({
  placeKey,
  registry,
  store,
}: {
  placeKey: string;
  registry: CodeFenceRegistry;
  store: SurfaceExtensionStore;
}) {
  const matchers = useContext(HostMarkdownMatchersContext);
  store.seed({ placeKey, registry, matchers });
  useEffect(() => {
    store.publish({ placeKey, registry, matchers });
  }, [matchers, placeKey, registry, store]);
  return null;
}

function ActiveExtensions({
  theme,
  serverId,
  workspaceId,
  agentId,
  placeKey,
  store,
}: SurfacePlace & {
  theme: PluginHostProps["theme"];
  placeKey: string;
  store: SurfaceExtensionStore;
}) {
  const registry = usePluginCodeBlockRegistry({ serverId, workspaceId, agentId, theme });
  useEffect(() => () => store.publish(null), [store]);
  return (
    <PluginMarkdownMatchers serverId={serverId} workspaceId={workspaceId} agentId={agentId}>
      <MatcherCollector placeKey={placeKey} registry={registry} store={store} />
    </PluginMarkdownMatchers>
  );
}

const ThemedActiveExtensions = withUnistyles(ActiveExtensions);

function SurfaceProviders({
  place,
  placeKey,
  active,
  store,
  fallbackRegistry,
  fallbackMatchers,
  children,
}: {
  place: ActiveSurfacePlace;
  placeKey: string;
  active: boolean;
  store: SurfaceExtensionStore;
  fallbackRegistry: CodeFenceRegistry;
  fallbackMatchers: HostMarkdownMatcherSet | null;
  children: ReactNode;
}) {
  const getSnapshot = useCallback(() => store.getSnapshot(placeKey), [placeKey, store]);
  const published = useSyncExternalStore(
    active ? store.subscribe : NO_SUBSCRIBE,
    active ? getSnapshot : GET_NULL,
    active ? getSnapshot : GET_NULL,
  );
  const registry = published ? published.registry : fallbackRegistry;
  const matchers = published ? published.matchers : fallbackMatchers;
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
  const [store] = useState(() => new SurfaceExtensionStore());

  const reusesOuter =
    around !== null &&
    around.hasExtensions === hasExtensions &&
    around.serverId === serverId &&
    around.workspaceId === workspaceId &&
    (!hasExtensions || around.agentId === agentId);
  const active = hasExtensions && !reusesOuter;
  const placeKey = `${serverId}\0${workspaceId ?? ""}\0${agentId ?? ""}`;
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

  return (
    <>
      {active ? (
        <ThemedActiveExtensions
          serverId={serverId}
          workspaceId={workspaceId}
          agentId={agentId}
          placeKey={placeKey}
          store={store}
          uniProps={pluginThemeMapping}
        />
      ) : null}
      <SurfaceProviders
        place={place}
        placeKey={placeKey}
        active={active}
        store={store}
        fallbackRegistry={fallbackRegistry}
        fallbackMatchers={fallbackMatchers}
      >
        {children}
      </SurfaceProviders>
    </>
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
