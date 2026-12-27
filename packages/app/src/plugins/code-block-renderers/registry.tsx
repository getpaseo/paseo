import { isValidElement, useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type {
  PluginCodeBlockContext,
  PluginCodeBlockRendererContribution,
  PluginHostProps,
} from "@getpaseo/plugin/client";
import {
  createSurfaceCodeFenceRegistry,
  FenceDrawing,
  FencedCodeBlock,
  type CodeFence,
  type CodeFenceRegistry,
  type CodeFenceRenderer,
} from "@/components/markdown/fence";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { useUnchangedValue } from "@/hooks/use-unchanged-value";
import { PluginInstallationProvider } from "../installation-provider";
import { usePluginHostProps } from "../item-host";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";

interface Target {
  plugin: InstalledPlugin;
  renderer: PluginCodeBlockRendererContribution;
}

const NO_SUBSCRIBE = () => () => {};
const EMPTY_PLUGINS: InstalledPlugin[] = [];
const GET_EMPTY_PLUGINS = () => EMPTY_PLUGINS;
const EMPTY_TARGETS: readonly Target[] = [];

/** A publish copies every plugin, so only a new contribution or language is a change. */
function isSameTargets(a: readonly Target[], b: readonly Target[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (target, index) =>
        target.renderer === b[index].renderer && target.plugin.locale === b[index].plugin.locale,
    )
  );
}

/** A host's renderers in the order they are asked: the plugins' published order, then registration. */
function useTargets(serverId: string, enabled: boolean): readonly Target[] {
  const plugins = useSyncExternalStore(
    enabled ? pluginRegistry.subscribe : NO_SUBSCRIBE,
    enabled ? pluginRegistry.getSnapshot : GET_EMPTY_PLUGINS,
    enabled ? pluginRegistry.getSnapshot : GET_EMPTY_PLUGINS,
  );
  const targets = useMemo(
    () =>
      enabled
        ? plugins
            .filter((plugin) => plugin.serverId === serverId)
            .flatMap((plugin) =>
              plugin.codeBlockRenderers.map((renderer) => ({ plugin, renderer })),
            )
        : EMPTY_TARGETS,
    [enabled, plugins, serverId],
  );
  return useUnchangedValue(targets, isSameTargets);
}

function warnRenderFailed(error: unknown, componentStack: string | null | undefined): void {
  console.warn("[Plugins] Code block render failed", error, componentStack);
}

/** A plugin's element under its installation. If it throws, the fence is a code block again. */
function PluginCodeBlock({
  plugin,
  fence: { code, language, phase },
  children,
}: {
  plugin: InstalledPlugin;
  fence: CodeFence;
  children: ReactNode;
}) {
  const renderCodeBlock = useCallback(
    () => <FencedCodeBlock code={code} language={language} />,
    [code, language],
  );
  return (
    <RenderErrorBoundary
      resetKeys={[plugin.lifetime, code, language, phase]}
      onError={warnRenderFailed}
      renderError={renderCodeBlock}
    >
      <FenceDrawing code={code} language={language}>
        <PluginInstallationProvider plugin={plugin}>{children}</PluginInstallationProvider>
      </FenceDrawing>
    </RenderErrorBoundary>
  );
}

function toCodeFenceRenderer(
  { plugin, renderer }: Target,
  surface: PluginHostProps & PluginCodeBlockContext,
): CodeFenceRenderer {
  return {
    languages: renderer.languages,
    priority: "plugin",
    render(fence) {
      const element = renderer.render({ ...surface, ...fence });
      // Anything else, such as the promise of an `async` render, leaves the code block.
      if (!isValidElement(element)) return null;
      return (
        <PluginCodeBlock key={`${plugin.id}/${renderer.id}`} plugin={plugin} fence={fence}>
          {element}
        </PluginCodeBlock>
      );
    },
  };
}

function codeBlockContext(workspaceId?: string, agentId?: string): PluginCodeBlockContext {
  if (!workspaceId) return { context: "global" };
  if (!agentId) return { context: "workspace", workspaceId };
  return { context: "agent", workspaceId, agentId };
}

/** The built-in renderers plus the host's plugins, told where the Markdown is shown. */
export function usePluginCodeBlockRegistry(options: {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
  theme: PluginHostProps["theme"];
  enabled?: true;
}): CodeFenceRegistry;
export function usePluginCodeBlockRegistry(options: {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
  theme: PluginHostProps["theme"] | null;
  enabled: boolean;
}): CodeFenceRegistry | null;
export function usePluginCodeBlockRegistry({
  serverId,
  workspaceId,
  agentId,
  theme: currentTheme,
  enabled = true,
}: {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
  theme: PluginHostProps["theme"] | null;
  enabled?: boolean;
}): CodeFenceRegistry | null {
  const targets = useTargets(serverId, enabled);
  // The mapping that provides the theme rebuilds it on every render.
  const theme = useUnchangedValue(currentTheme);
  const hostProps = usePluginHostProps(serverId, theme, enabled);
  return useMemo(() => {
    if (!enabled || !hostProps) return null;
    const surface = { ...hostProps, ...codeBlockContext(workspaceId, agentId) };
    return createSurfaceCodeFenceRegistry(
      targets.map((target) => toCodeFenceRenderer(target, surface)),
    );
  }, [agentId, enabled, hostProps, targets, workspaceId]);
}
