import { useCallback, useEffect, useState } from "react";
import { getDesktopHost, type DesktopBrowserLoginRequestEvent } from "@/desktop/host";
import { workspaceContainsBrowser } from "@/desktop/browser/new-tab-requests";
import { getIsElectron } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";

export type BrowserLoginRequest = DesktopBrowserLoginRequestEvent;
export interface BrowserLoginCredentials {
  username: string;
  password: string;
}

export function readBrowserLoginRequest(payload: unknown): BrowserLoginRequest | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const { requestId, browserId, host, realm, url } = payload as Partial<BrowserLoginRequest>;
  if (
    typeof requestId !== "string" ||
    !requestId ||
    typeof browserId !== "string" ||
    !browserId ||
    typeof host !== "string" ||
    typeof realm !== "string" ||
    typeof url !== "string"
  ) {
    return null;
  }
  return { requestId, browserId, host, realm, url };
}

function readCancelledRequestId(payload: unknown): string | null {
  const requestId = (payload as { requestId?: unknown } | null)?.requestId;
  return typeof requestId === "string" ? requestId : null;
}

/**
 * Collects the HTTP sign-in requests that embedded browser tabs of this workspace make.
 * The dialog answers the first one; the rest wait their turn.
 */
export function useDesktopBrowserLoginRequests(input: {
  enabled: boolean;
  workspaceLayout: WorkspaceLayout | null | undefined;
}): {
  request: BrowserLoginRequest | null;
  answer: (credentials: BrowserLoginCredentials | null) => void;
} {
  const [queue, setQueue] = useState<BrowserLoginRequest[]>([]);

  const handleRequest = useStableEvent((payload: unknown) => {
    const request = readBrowserLoginRequest(payload);
    if (!request) {
      return;
    }
    if (
      !workspaceContainsBrowser({
        workspaceLayout: input.workspaceLayout,
        browserId: request.browserId,
      })
    ) {
      // The tab lives in a workspace that is not on screen, so no dialog can show for it.
      // Cancel now, otherwise the page would wait for an answer that never comes.
      getDesktopHost()?.browser?.answerLogin?.({ requestId: request.requestId, credentials: null });
      return;
    }
    setQueue((current) => [...current, request]);
  });

  const handleCancelled = useStableEvent((payload: unknown) => {
    const requestId = readCancelledRequestId(payload);
    if (requestId) {
      setQueue((current) => current.filter((entry) => entry.requestId !== requestId));
    }
  });

  useEffect(() => {
    if (!input.enabled || !getIsElectron()) {
      return;
    }
    const events = getDesktopHost()?.events;
    const subscriptions = [
      events?.on?.("browser-login-request", handleRequest),
      events?.on?.("browser-login-cancelled", handleCancelled),
    ];
    return () => {
      for (const unsubscribe of subscriptions) {
        if (typeof unsubscribe === "function") {
          unsubscribe();
        } else {
          void unsubscribe?.then((dispose) => dispose());
        }
      }
    };
  }, [handleCancelled, handleRequest, input.enabled]);

  const current = queue[0] ?? null;
  const answer = useCallback(
    (credentials: BrowserLoginCredentials | null) => {
      if (!current) {
        return;
      }
      getDesktopHost()?.browser?.answerLogin?.({ requestId: current.requestId, credentials });
      setQueue((entries) => entries.filter((entry) => entry.requestId !== current.requestId));
    },
    [current],
  );

  return { request: current, answer };
}
