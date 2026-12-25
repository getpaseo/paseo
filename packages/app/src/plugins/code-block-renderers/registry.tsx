import { isValidElement, useCallback, useMemo, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import {
  MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE,
  MARKDOWN_COPY_LANGUAGE_ATTRIBUTE,
} from "@/assistant-selection-copy/markup";
import {
  createSurfaceCodeFenceRegistry,
  type CodeFence,
  type CodeFenceRegistry,
  type CodeFenceRenderer,
} from "@/components/markdown/fence";
import { FencedCodeBlock } from "@/components/markdown/fence/code-block";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useUnchangedValue } from "@/hooks/use-unchanged-value";
import { useHosts } from "@/runtime/host-runtime";
import { PluginInstallationProvider } from "../installation-provider";
import { resolvePluginPlatform } from "../platform";
import { useInstalledPlugins } from "../registry";
import type {
  InstalledPlugin,
  PluginCodeBlockContext,
  PluginCodeBlockRendererContribution,
} from "../types";

interface Target {
  plugin: InstalledPlugin;
  renderer: PluginCodeBlockRendererContribution;
}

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

/** A host's renderers in the order they are asked: by plugin ID, then by registration. */
function useTargets(serverId: string): readonly Target[] {
  const plugins = useInstalledPlugins();
  const targets = useMemo(
    () =>
      plugins
        .filter((plugin) => plugin.serverId === serverId)
        .sort((a, b) => a.id.localeCompare(b.id))
        .flatMap((plugin) => plugin.codeBlockRenderers.map((renderer) => ({ plugin, renderer }))),
    [plugins, serverId],
  );
  return useUnchangedValue(targets, isSameTargets);
}

function warnRenderFailed(error: unknown, componentStack: string | null | undefined): void {
  console.warn("[Plugins] Code block render failed", error, componentStack);
}

const COPY_WRAPPER_STYLE = { display: "contents" } as const;

/** A drawing stands in for its fence, so copying across it takes the source from here. */
function CopiesAsFence({
  code,
  language,
  children,
}: {
  code: string;
  language: string;
  children: ReactNode;
}) {
  if (!isWeb) return children;
  const source = {
    [MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE]: code,
    [MARKDOWN_COPY_LANGUAGE_ATTRIBUTE]: language,
  };
  return (
    <div style={COPY_WRAPPER_STYLE} {...source}>
      {children}
    </div>
  );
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
      <CopiesAsFence code={code} language={language}>
        <PluginInstallationProvider plugin={plugin}>{children}</PluginInstallationProvider>
      </CopiesAsFence>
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
export function usePluginCodeBlockRegistry({
  serverId,
  workspaceId,
  agentId,
  theme: currentTheme,
}: {
  serverId: string;
  workspaceId?: string;
  agentId?: string;
  theme: PluginHostProps["theme"];
}): CodeFenceRegistry {
  const targets = useTargets(serverId);
  // The mapping that provides the theme rebuilds it on every render.
  const theme = useUnchangedValue(currentTheme);
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const label = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  return useMemo(() => {
    const surface = {
      theme,
      host: { id: serverId, label },
      layout: { compact, platform: resolvePluginPlatform() },
      ...codeBlockContext(workspaceId, agentId),
    };
    return createSurfaceCodeFenceRegistry(
      targets.map((target) => toCodeFenceRenderer(target, surface)),
    );
  }, [agentId, compact, label, serverId, targets, theme, workspaceId]);
}
