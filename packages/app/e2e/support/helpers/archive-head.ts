import { expect, type Page } from "@playwright/test";
import { parseWsJsonFrame } from "./ws-frames";

interface SessionMessage {
  type?: unknown;
  payload?: unknown;
}

function readSessionMessage(frame: string | Buffer): SessionMessage | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: SessionMessage }>(frame);
  if (!envelope) return null;
  return envelope.type === "session" ? (envelope.message ?? null) : envelope;
}

/** Watches what the app asks of its host about archived workspaces, and what the host pushes. */
export function observeArchivedWorkspaces(page: Page) {
  let listRequests = 0;
  const pushed: string[] = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (readSessionMessage(payload)?.type === "workspace.archive.list.request") listRequests++;
    });
    socket.on("framereceived", ({ payload }) => {
      const message = readSessionMessage(payload);
      if (message?.type === "workspace.archive.update") pushed.push(JSON.stringify(message));
    });
  });
  return {
    /** How many times the app asked the host for its archived workspaces. */
    listRequests: () => listRequests,
    /** The host pushes the archive of `workspaceId` into the app's head. */
    async expectPushed(workspaceId: string): Promise<void> {
      await expect
        .poll(() => pushed.some((update) => update.includes(workspaceId)), { timeout: 30_000 })
        .toBe(true);
    },
  };
}
