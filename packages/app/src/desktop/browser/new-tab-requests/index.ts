import { useEffect } from "react";
import { getDesktopHost, type DesktopBrowserNewTabRequestEvent } from "@/desktop/host";
import {
  collectAllTabs,
  findPaneContainingTab,
  FOCUSED_PANE_PLACEMENT,
  type OpenWorkspaceTabInput,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import { getIsElectron } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";

export type BrowserNewTabRequest = DesktopBrowserNewTabRequestEvent;

export interface ResolvedBrowserNewTabRequest extends BrowserNewTabRequest {
  sourceTabId: string;
  sourcePaneId: string;
}

function isAllowedBrowserNewTabUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.href === "about:blank"
    );
  } catch {
    return false;
  }
}

function readDesktopBrowserNewTabRequest(payload: unknown): BrowserNewTabRequest | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const candidate = payload as Partial<BrowserNewTabRequest>;
  if (typeof candidate.sourceBrowserId !== "string" || !candidate.sourceBrowserId.trim()) {
    return null;
  }
  if (typeof candidate.url !== "string" || !isAllowedBrowserNewTabUrl(candidate.url)) {
    return null;
  }
  return {
    sourceBrowserId: candidate.sourceBrowserId,
    url: candidate.url,
  };
}

function findWorkspaceBrowserTabLocation(input: {
  workspaceLayout: WorkspaceLayout | null | undefined;
  browserId: string;
}): { tabId: string; paneId: string } | null {
  if (!input.workspaceLayout) {
    return null;
  }
  const sourceTab = collectAllTabs(input.workspaceLayout.root).find((tab) => {
    return tab.target.kind === "browser" && tab.target.browserId === input.browserId;
  });
  if (!sourceTab) {
    return null;
  }
  const sourcePane = findPaneContainingTab(input.workspaceLayout.root, sourceTab.tabId);
  if (!sourcePane) {
    return null;
  }
  return {
    tabId: sourceTab.tabId,
    paneId: sourcePane.id,
  };
}

export function resolveBrowserNewTabRequest(input: {
  payload: unknown;
  workspaceLayout: WorkspaceLayout | null | undefined;
}): ResolvedBrowserNewTabRequest | null {
  const request = readDesktopBrowserNewTabRequest(input.payload);
  if (!request) {
    return null;
  }
  const sourceLocation = findWorkspaceBrowserTabLocation({
    workspaceLayout: input.workspaceLayout,
    browserId: request.sourceBrowserId,
  });
  if (!sourceLocation) {
    return null;
  }
  return {
    ...request,
    sourceTabId: sourceLocation.tabId,
    sourcePaneId: sourceLocation.paneId,
  };
}

export function buildBrowserNewTabOpenInput(input: {
  workspaceKey: string;
  browserId: string;
  request?: Pick<ResolvedBrowserNewTabRequest, "sourceTabId" | "sourcePaneId">;
}): Pick<
  OpenWorkspaceTabInput,
  "workspaceKey" | "target" | "intent" | "placement" | "insertionPosition" | "parentTabId"
> {
  return {
    workspaceKey: input.workspaceKey,
    target: { kind: "browser", browserId: input.browserId },
    intent: "reveal",
    placement: input.request?.sourcePaneId
      ? { mode: "pane", paneId: input.request.sourcePaneId }
      : FOCUSED_PANE_PLACEMENT,
    insertionPosition: input.request?.sourceTabId
      ? { afterTabId: input.request.sourceTabId }
      : undefined,
    parentTabId: input.request?.sourceTabId,
  };
}

export function useDesktopBrowserNewTabRequests(input: {
  enabled: boolean;
  workspaceLayout: WorkspaceLayout | null | undefined;
  openUrl: (url: string, request: ResolvedBrowserNewTabRequest) => void;
}): void {
  const handleNewTabRequest = useStableEvent((payload: unknown) => {
    const request = resolveBrowserNewTabRequest({
      payload,
      workspaceLayout: input.workspaceLayout,
    });
    if (!request) {
      return;
    }
    input.openUrl(request.url, request);
  });

  useEffect(() => {
    if (!input.enabled || !getIsElectron()) {
      return;
    }
    const unsubscribe = getDesktopHost()?.events?.on?.(
      "browser-new-tab-request",
      handleNewTabRequest,
    );
    if (typeof unsubscribe === "function") {
      return unsubscribe;
    }
    return () => {
      void unsubscribe?.then((dispose) => dispose());
    };
  }, [handleNewTabRequest, input.enabled]);
}
