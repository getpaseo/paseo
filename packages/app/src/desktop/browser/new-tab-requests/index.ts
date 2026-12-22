import { useEffect } from "react";
import { getDesktopHost, type DesktopBrowserNewTabRequestEvent } from "@/desktop/host";
import { collectAllTabs, type WorkspaceLayout } from "@/stores/workspace-layout-store";
import { getIsElectron } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";

export type BrowserNewTabRequest = DesktopBrowserNewTabRequestEvent;

const BROWSER_NEW_TAB_REQUEST_EVENT = "browser-new-tab-request";

type BrowserNewTabRequestHandler = (payload: unknown) => void;

interface DesktopEventSubscription {
  dispose: (() => void) | null;
  released: boolean;
}

// The workspace deck keeps up to 10 workspace screens mounted and each one runs this hook.
// Registering a desktop listener per screen reached the EventEmitter limit, and because the
// desktop bridge resolves the unsubscribe from a Promise, replacing a retained screen added
// the new listener before the old one was removed. One shared listener fans requests out to
// the mounted hooks instead (#13496).
const handlers = new Set<BrowserNewTabRequestHandler>();
let desktopSubscription: DesktopEventSubscription | null = null;

function dispatchBrowserNewTabRequest(payload: unknown): void {
  for (const handler of Array.from(handlers)) {
    handler(payload);
  }
}

function retainDesktopSubscription(): boolean {
  if (desktopSubscription) {
    desktopSubscription.released = false;
    return true;
  }
  const subscription = getDesktopHost()?.events?.on?.(
    BROWSER_NEW_TAB_REQUEST_EVENT,
    dispatchBrowserNewTabRequest,
  );
  if (!subscription) {
    return false;
  }
  const entry: DesktopEventSubscription = { dispose: null, released: false };
  desktopSubscription = entry;
  if (typeof subscription === "function") {
    entry.dispose = subscription;
  } else {
    void subscription.then((dispose) => {
      entry.dispose = dispose;
      if (entry.released && desktopSubscription === entry) {
        desktopSubscription = null;
        dispose();
      }
      return;
    });
  }
  return true;
}

function releaseDesktopSubscription(): void {
  const entry = desktopSubscription;
  if (!entry) {
    return;
  }
  entry.released = true;
  if (!entry.dispose) {
    return;
  }
  desktopSubscription = null;
  entry.dispose();
}

function subscribeToBrowserNewTabRequests(handler: BrowserNewTabRequestHandler): () => void {
  if (!retainDesktopSubscription()) {
    return () => {};
  }
  handlers.add(handler);
  return () => {
    if (!handlers.delete(handler)) {
      return;
    }
    if (handlers.size === 0) {
      releaseDesktopSubscription();
    }
  };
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

function workspaceContainsBrowser(input: {
  workspaceLayout: WorkspaceLayout | null | undefined;
  browserId: string;
}): boolean {
  if (!input.workspaceLayout) {
    return false;
  }
  return collectAllTabs(input.workspaceLayout.root).some((tab) => {
    return tab.target.kind === "browser" && tab.target.browserId === input.browserId;
  });
}

export function resolveBrowserNewTabRequest(input: {
  payload: unknown;
  workspaceLayout: WorkspaceLayout | null | undefined;
}): BrowserNewTabRequest | null {
  const request = readDesktopBrowserNewTabRequest(input.payload);
  if (!request) {
    return null;
  }
  if (
    !workspaceContainsBrowser({
      workspaceLayout: input.workspaceLayout,
      browserId: request.sourceBrowserId,
    })
  ) {
    return null;
  }
  return request;
}

export function useDesktopBrowserNewTabRequests(input: {
  enabled: boolean;
  workspaceLayout: WorkspaceLayout | null | undefined;
  openUrl: (url: string, request: BrowserNewTabRequest) => void;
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
    return subscribeToBrowserNewTabRequests(handleNewTabRequest);
  }, [handleNewTabRequest, input.enabled]);
}
