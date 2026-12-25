import { ComposerEditingScope } from "@/composer/editing-session";
import React, { useMemo, useState } from "react";
import equal from "fast-deep-equal";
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
import { getPanelRegistration } from "@/panels/panel-registry";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { RenderProfile } from "@/utils/render-profiler";
import type { PaneHost } from "@/panels/panel-manifest";
import { createPaneCommands } from "@/screens/workspace/pane-commands";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { supportsDesktopPaneSplits } from "@/constants/layout";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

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
 * The layout rebuilds a tab's target on every write to the tab. Panels get the one they already
 * have until its value differs.
 */
function useUnchangedTarget(next: WorkspaceTabTarget): WorkspaceTabTarget {
  const [held, setHeld] = useState(next);
  if (held !== next && !equal(held, next)) {
    setHeld(next);
    return next;
  }
  return held;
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
  const target = useUnchangedTarget(tab.target);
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

  return (
    <RenderProfile id={`WorkspacePaneContent:${target.kind}:${tabId}`}>
      <PaneProvider
        value={paneContextValue}
        target={target}
        state={state}
        panelRevision={panelRevision}
      >
        <PaneFocusProvider value={paneFocusValue}>
          <ComposerEditingScope tabId={tabId} targetKey={JSON.stringify(target)}>
            <RenderErrorBoundary
              resetKeys={[key, target, state]}
              onError={logPanelRenderError}
              renderError={renderPanelError}
            >
              {panel}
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
