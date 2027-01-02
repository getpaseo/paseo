import { ComposerEditingScope } from "@/composer/editing-session";
import React, { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { RenderErrorFallback } from "@/components/render-error-fallback";
import {
  useSwitchDestination,
  useSwitchDestinationReport,
  SWITCH_ERROR_CONTENT,
} from "@/mobile-panels/switch-cover";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
} from "@/panels/pane-context";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useUnchangedValue } from "@/hooks/use-unchanged-value";
import { getPanelRegistration } from "@/panels/panel-registry";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { RenderProfile } from "@/utils/render-profiler";
import type { PaneHost } from "@/panels/panel-manifest";
import { createPaneCommands } from "@/screens/workspace/pane-commands";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { supportsDesktopPaneSplits } from "@/constants/layout";
import { useWorkspaceScreenModel } from "@/workspace/context";
import { PluginMarkdownSurface } from "@/plugins/markdown-surface";

export interface WorkspacePaneContentProps {
  tab: WorkspaceTabDescriptor;
  /**
   * The host passes this along with `tab` so both reach the panel in one commit, also across a
   * sheet's portal. Read it with `useTabPanelRevision`.
   */
  panelRevision: number;
  paneId: string | null;
  host: PaneHost;
  /**
   * Keys the panel component. A host that rebinds one mounted panel to another tab passes a key
   * that does not name the tab. The default remounts the panel per tab.
   */
  panelKey?: string;
  focusPaneBeforeOpen?: boolean;
  /** Replaces the guarded tab close, for a host that closes its tab another way. */
  onCloseCurrentTab?: () => void;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onFocusPane?: () => void;
}

export function useTabPanelRevision(workspaceKey: string, tabId: string): number {
  return useWorkspaceLayoutStore(
    (state) => state.panelRevisionByWorkspace[workspaceKey]?.[tabId] ?? 0,
  );
}

function logPanelRenderError(error: unknown, componentStack: string | null | undefined): void {
  console.error("[WorkspacePanel] Render failed", error, componentStack);
}

function renderPanelError(error: string, retry: () => void) {
  return <PanelRenderError error={error} onRetry={retry} />;
}

function PanelRenderError({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const switchDestination = useSwitchDestination();
  useSwitchDestinationReport(switchDestination, SWITCH_ERROR_CONTENT);
  return (
    <RenderErrorFallback
      title={t("panels.renderError.title")}
      error={error}
      onRetry={onRetry}
      style={styles.renderError}
      testID="panel-render-error"
      retryTestID="panel-render-error-retry"
    />
  );
}

/**
 * Keys a tab by its target values.
 */
function encodeOptionalString(value: string | undefined): string {
  return value === undefined ? "0:" : `1:${value.length}:${value}`;
}

function encodePluginParams(params: Record<string, string | number> | undefined): string {
  if (params === undefined) return "0";
  let out = "1";
  for (const key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const value = params[key];
    if (typeof value === "string") {
      out += `:${key.length}:${key}=s${value.length}:${value}`;
    } else {
      out += `:${key.length}:${key}=n${String(value)}`;
    }
  }
  return out;
}

export function workspaceTabTargetKey(target: WorkspaceTabTarget): string {
  switch (target.kind) {
    case "new_tab":
    case "changes_tree":
    case "files":
    case "pull_request":
      return target.kind;
    case "agent":
      return `agent:${target.agentId}`;
    case "terminal":
      return `terminal:${target.terminalId}`;
    case "browser":
      return `browser:${target.browserId}`;
    case "setup":
      return `setup:${target.workspaceId}`;
    case "commit_diff":
      return `commit_diff:${target.sha}`;
    case "provider_subagent":
      return `provider_subagent:${target.parentAgentId.length}:${target.parentAgentId}:${target.subagentId}`;
    case "file":
      return `file:${target.path.length}:${target.path}:${target.lineStart === undefined ? "" : target.lineStart}:${target.lineEnd === undefined ? "" : target.lineEnd}`;
    case "working_diff":
      return `working_diff:${encodeOptionalString(target.focusPath)}:${target.focusRequestId === undefined ? "" : target.focusRequestId}`;
    case "draft":
      return target.setup === undefined
        ? `draft:0:${target.draftId}`
        : `draft:1:${target.draftId.length}:${target.draftId}:${JSON.stringify(target.setup)}`;
    case "plugin": {
      const base = `plugin:${target.pluginId.length}:${target.pluginId}:${target.panelId.length}:${target.panelId}:${target.context}`;
      const contextPart =
        target.context === "agent" ? `:${target.agentId.length}:${target.agentId}` : "";
      return `${base}${contextPart}|${encodeOptionalString(target.identityKey)}|${encodePluginParams(target.params)}`;
    }
  }
}

/**
 * Mounts one panel with its pane context. A render error stays inside the panel, so every host
 * (explorer, split pane, compact center, sheet) keeps the rest of the app alive.
 */
export function WorkspacePaneContent({
  tab,
  panelRevision,
  paneId,
  host,
  panelKey,
  focusPaneBeforeOpen = false,
  onCloseCurrentTab,
  isWorkspaceFocused,
  isPaneFocused,
  onFocusPane,
}: WorkspacePaneContentProps) {
  const model = useWorkspaceScreenModel();
  const { workspace } = model;
  const { tabId, state } = tab;
  // The layout rebuilds a tab's target on every write to the tab.
  const target = useUnchangedValue(tab.target);
  const registration = getPanelRegistration(tab.kind);
  invariant(registration, `No panel registration for kind: ${tab.kind}`);
  const Component = registration.component;
  const key = `${workspace.key}:${tabId}`;

  const closeCurrentTab = useStableEvent(() => {
    if (onCloseCurrentTab) {
      onCloseCurrentTab();
      return;
    }
    void model.commands.tabs.close(tabId);
  });
  const canOpenToSide = host === "explorer" && supportsDesktopPaneSplits();
  const commands = useMemo(
    () =>
      createPaneCommands({
        model,
        tabId,
        paneId,
        focusPaneBeforeOpen,
        canOpenToSide,
        closeCurrentTab,
      }),
    [model, tabId, paneId, focusPaneBeforeOpen, canOpenToSide, closeCurrentTab],
  );
  const paneContextValue = useMemo(
    () => ({ workspace, tabId, paneId, host, commands }),
    [workspace, tabId, paneId, host, commands],
  );
  const paneFocusValue = useMemo(
    () =>
      createPaneFocusContextValue({
        isWorkspaceFocused,
        isPaneFocused,
        onFocusPane,
      }),
    [isPaneFocused, isWorkspaceFocused, onFocusPane],
  );
  // One element for the life of the panel, so this component's renders stop here and the panel
  // re-renders only for the pane values it reads.
  const componentKey = panelKey ?? key;
  const panel = useMemo(() => <Component key={componentKey} />, [Component, componentKey]);
  const targetKey = useMemo(() => workspaceTabTargetKey(target), [target]);

  return (
    <RenderProfile id={`WorkspacePaneContent:${target.kind}:${tabId}`}>
      <PaneProvider
        value={paneContextValue}
        target={target}
        state={state}
        panelRevision={panelRevision}
      >
        <PaneFocusProvider value={paneFocusValue}>
          <ComposerEditingScope tabId={tabId} targetKey={targetKey}>
            <RenderErrorBoundary
              resetKeys={[key, target, state]}
              onError={logPanelRenderError}
              renderError={renderPanelError}
            >
              <PluginMarkdownSurface
                serverId={workspace.serverId}
                workspaceId={workspace.workspaceId}
              >
                {panel}
              </PluginMarkdownSurface>
            </RenderErrorBoundary>
          </ComposerEditingScope>
        </PaneFocusProvider>
      </PaneProvider>
    </RenderProfile>
  );
}

const styles = StyleSheet.create((theme) => ({
  renderError: {
    padding: theme.spacing[4],
  },
}));
