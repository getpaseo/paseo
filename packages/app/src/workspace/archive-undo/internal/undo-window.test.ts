import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi, ToastShowOptions } from "@/components/toast-host";
import { clearWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import {
  archiveWorkspaceWithUndo,
  archiveWorkspacesWithUndo,
  undoLatestWorkspaceArchive,
  type UndoableWorkspaceArchiveClient,
} from "@/workspace/archive-undo";
import { WorkspaceArchiveBlockedError } from "@/workspace/workspace-archive";

const SERVER_ID = "workspace-archive-undo-window";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function workspace(id: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: "project",
    projectDisplayName: "Project",
    projectRootPath: "/repo/project",
    workspaceDirectory: `/repo/project/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status: "done",
    archivingAt: null,
    statusEnteredAt: null,
    diffStat: null,
    scripts: [],
  };
}

/** A toast host with one slot, like the app's: a new toast replaces the shown one. */
function createToastHost() {
  let shown: { content: ReactNode; options?: ToastShowOptions; dismiss: () => void } | null = null;
  const idleCallbacks: Array<() => void> = [];
  const errors: string[] = [];
  const flushIdle = () => {
    if (shown !== null || idleCallbacks.length === 0) return;
    for (const callback of idleCallbacks.splice(0)) {
      callback();
    }
  };
  const api: ToastApi = {
    show: (content, options) => {
      const previous = shown;
      const entry = {
        content,
        options,
        dismiss: () => {
          if (shown !== entry) return;
          shown = null;
          options?.onDismiss?.("dismissed");
          flushIdle();
        },
      };
      shown = entry;
      previous?.options?.onDismiss?.("replaced");
      return entry.dismiss;
    },
    copied: () => {},
    error: (message) => {
      errors.push(message);
      api.show(message, { variant: "error" });
    },
    whenIdle: (callback) => {
      if (shown === null) {
        callback();
        return;
      }
      idleCallbacks.push(callback);
    },
  };
  return {
    api,
    errors,
    get shownTestID() {
      return shown?.options?.testID ?? null;
    },
    get shownVariant() {
      return shown?.options?.variant ?? null;
    },
    get shownDurationMs() {
      return shown?.options?.durationMs ?? null;
    },
    /** The text on the shown toast: a plain message, or the message the archived toast renders. */
    get shownMessage() {
      const content = shown?.content;
      if (typeof content === "string") return content;
      return isValidElement<{ message?: string }>(content) ? (content.props.message ?? null) : null;
    },
    timeOut: () => shown?.dismiss(),
  };
}

type ArchivePayload = Awaited<ReturnType<UndoableWorkspaceArchiveClient["archiveWorkspace"]>>;

function createClient() {
  const archives = new Map<string, Deferred<ArchivePayload>>();
  const undos = new Map<string, Deferred<void>>();
  const client: UndoableWorkspaceArchiveClient = {
    archiveWorkspace: (workspaceId) => {
      const response = deferred<ArchivePayload>();
      archives.set(workspaceId, response);
      return response.promise;
    },
    undoWorkspaceArchive: (workspaceId) => {
      const response = deferred<void>();
      undos.set(workspaceId, response);
      return response.promise;
    },
  };
  return {
    client,
    finishArchive: (workspaceId: string, payload: Partial<ArchivePayload> = {}) =>
      archives.get(workspaceId)?.resolve({ error: null, ...payload }),
    undoRequested: (workspaceId: string) => undos.has(workspaceId),
    finishUndo: (workspaceId: string) => undos.get(workspaceId)?.resolve(),
    failUndo: (workspaceId: string, error: Error) => undos.get(workspaceId)?.reject(error),
  };
}

function storedWorkspace(id: string): WorkspaceDescriptor | undefined {
  return useSessionStore.getState().sessions[SERVER_ID]?.workspaces.get(id);
}

function startArchive(input: {
  host: ReturnType<typeof createClient>;
  toast: ReturnType<typeof createToastHost>;
  workspaceId: string;
  committed: string[];
}) {
  return archiveWorkspaceWithUndo({
    client: input.host.client,
    workspace: { serverId: SERVER_ID, workspaceId: input.workspaceId },
    toast: input.toast.api,
    onArchiveCommitted: () => input.committed.push(input.workspaceId),
  });
}

beforeEach(() => {
  seedSessionHosts([SERVER_ID]);
  useSessionStore.getState().initializeSession(SERVER_ID, {} as DaemonClient);
  getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [
    workspace("a"),
    workspace("b"),
    workspace("c"),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
  while (undoLatestWorkspaceArchive()) {
    // Drain any open undo windows across hosts.
  }
  clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: "a" });
  clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: "b" });
  clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: "c" });
  seedSessionHosts([]);
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
});

describe("archiveWorkspaceWithUndo", () => {
  it("commits the archive only once its toast is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    expect(toast.shownTestID).toBe("workspace-archived-toast");
    host.finishArchive("a");
    await archive;
    expect(committed).toEqual([]);

    toast.timeOut();
    expect({ committed, undone: undoLatestWorkspaceArchive() }).toEqual({
      committed: ["a"],
      undone: false,
    });
  });

  it("keeps the layout when another client restores the workspace before the toast closes", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    host.finishArchive("a");
    await archive;
    clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: "a" });
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [workspace("a")]);
    toast.timeOut();

    expect({ committed, row: storedWorkspace("a") }).toEqual({
      committed: [],
      row: workspace("a"),
    });
  });

  it("commits when the archive finishes after its toast already timed out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    toast.timeOut();
    expect(committed).toEqual([]);
    host.finishArchive("a");
    await archive;

    expect(committed).toEqual(["a"]);
  });

  it("undo during a running archive brings the row back and never commits", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const archive = startArchive({ host, toast, workspaceId: "a", committed });
    expect(storedWorkspace("a")).toBeUndefined();

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({
      row: storedWorkspace("a"),
      undoRequested: host.undoRequested("a"),
      toast: toast.shownTestID,
    }).toEqual({ row: workspace("a"), undoRequested: true, toast: null });

    host.finishArchive("a", { canceled: true, error: "Workspace archive was undone" });
    await archive;
    host.finishUndo("a");
    toast.timeOut();

    expect({ committed, errors: toast.errors, row: storedWorkspace("a") }).toEqual({
      committed: [],
      errors: [],
      row: workspace("a"),
    });
  });

  it("does not claim Cmd+Z when no archive can be undone", async () => {
    const host = createClient();
    const toast = createToastHost();

    expect(undoLatestWorkspaceArchive()).toBe(false);

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a");
    await archive;
    toast.timeOut();

    expect(undoLatestWorkspaceArchive()).toBe(false);
    expect(host.undoRequested("a")).toBe(false);
  });

  it("a newer archive takes over undo and commits the older one", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    host.finishArchive("a");
    await first;
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    expect(committed).toEqual(["a"]);

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({ undoA: host.undoRequested("a"), undoB: host.undoRequested("b") }).toEqual({
      undoA: false,
      undoB: true,
    });
    host.finishArchive("b", { canceled: true });
    await second;
  });

  it("reports a failed undo and hides the row again", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a");
    await archive;
    undoLatestWorkspaceArchive();
    host.failUndo("a", new Error("Branch is gone"));
    await expect.poll(() => toast.errors).toEqual(["Couldn't undo the archive"]);

    expect(storedWorkspace("a")).toBeUndefined();
  });

  it("stays quiet about an archive that failed after the user undid it", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    undoLatestWorkspaceArchive();
    host.finishArchive("a", { error: "registry unavailable" });

    await expect(archive).resolves.toBeUndefined();
    expect(toast.errors).toEqual([]);
  });

  it("rejects a failed archive, closes its toast and puts the row back", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a", { error: "registry unavailable" });

    await expect(archive).rejects.toThrow("registry unavailable");
    expect({
      toast: toast.shownTestID,
      undone: undoLatestWorkspaceArchive(),
      row: storedWorkspace("a"),
    }).toEqual({ toast: null, undone: false, row: workspace("a") });
  });
});

describe("archiveWorkspacesWithUndo", () => {
  it("hides every workspace in the batch and undoes all of them together", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    expect(storedWorkspace("a")).toBeUndefined();
    expect(storedWorkspace("b")).toBeUndefined();
    expect(toast.shownTestID).toBe("workspace-archived-toast");

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({
      a: storedWorkspace("a"),
      b: storedWorkspace("b"),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      toast: toast.shownTestID,
    }).toEqual({
      a: workspace("a"),
      b: workspace("b"),
      undoA: true,
      undoB: true,
      toast: null,
    });

    host.finishArchive("a", { canceled: true });
    host.finishArchive("b", { canceled: true });
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    host.finishUndo("a");
    host.finishUndo("b");
    expect(committed).toEqual([]);
  });

  it("commits every workspace in the batch when the toast times out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b");
    await expect(batch.then((result) => result.failures)).resolves.toEqual([]);
    expect(committed).toEqual([]);

    toast.timeOut();
    expect(committed).toEqual(["a", "b"]);
  });

  it("notes on the Undo toast a directory the host archived but could not remove", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY: resource busy" },
    });
    await archive;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      undone: undoLatestWorkspaceArchive(),
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      undone: true,
    });
  });

  it("shows the directory left behind on its own toast once Undo has closed", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    toast.timeOut();
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" },
    });
    await archive;

    expect({ variant: toast.shownVariant, message: toast.shownMessage }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
    });
  });

  it("holds a folder left behind by an older archive until a newer archive's Undo is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    host.finishArchive("a", {
      directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" },
    });
    await first;
    const whileUndoIsUp = {
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    };
    toast.timeOut();

    expect({
      whileUndoIsUp,
      afterUndoIsGone: { variant: toast.shownVariant, message: toast.shownMessage },
      committed,
    }).toEqual({
      whileUndoIsUp: { toast: "workspace-archived-toast", variant: "default", message: null },
      afterUndoIsGone: {
        variant: "warning",
        message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      },
      committed: ["a"],
    });
    host.finishArchive("b");
    await second;
  });

  it("lists every folder one batch leaves behind on its Undo toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => {},
    });

    const batch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await batch;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      undone: undoLatestWorkspaceArchive(),
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: [
        "Workspace archived. Its folder is still on disk: /repo/project/a",
        "Workspace archived. Its folder is still on disk: /repo/project/b",
      ].join("\n"),
      undone: true,
    });
  });

  it("lists every folder left behind while a newer archive's Undo was up on one toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const first = startArchive({ host, toast, workspaceId: "a", committed });
    const second = startArchive({ host, toast, workspaceId: "b", committed });
    const third = startArchive({ host, toast, workspaceId: "c", committed });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await Promise.all([first, second]);
    toast.timeOut();

    expect({ variant: toast.shownVariant, message: toast.shownMessage }).toEqual({
      variant: "warning",
      message: [
        "Workspace archived. Its folder is still on disk: /repo/project/a",
        "Workspace archived. Its folder is still on disk: /repo/project/b",
      ].join("\n"),
    });
    host.finishArchive("c");
    await third;
  });

  it("adds more workspaces to a batch whose Undo is up, and one Undo restores all of them", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => committed.push(workspaceId),
    });

    const batch = archiveWorkspacesWithUndo({ entries: [entry("a")], toast: toast.api });
    host.finishArchive("a");
    const first = await batch;
    const more = first.archiveMore([entry("b")]);
    host.finishArchive("b");
    await more;

    expect({
      rows: [storedWorkspace("a"), storedWorkspace("b")],
      undone: undoLatestWorkspaceArchive(),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      committed,
    }).toEqual({
      rows: [undefined, undefined],
      undone: true,
      undoA: true,
      undoB: true,
      committed: [],
    });
  });

  it("gives more workspaces their own Undo once the batch's Undo is gone", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => committed.push(workspaceId),
    });

    const batch = archiveWorkspacesWithUndo({ entries: [entry("a")], toast: toast.api });
    host.finishArchive("a");
    const first = await batch;
    toast.timeOut();
    const more = first.archiveMore([entry("b")]);
    host.finishArchive("b");
    await more;

    expect({
      toast: toast.shownTestID,
      undone: undoLatestWorkspaceArchive(),
      undoA: host.undoRequested("a"),
      undoB: host.undoRequested("b"),
      committed,
    }).toEqual({
      toast: "workspace-archived-toast",
      undone: true,
      undoA: false,
      undoB: true,
      committed: ["a"],
    });
  });

  it("hands a blocked archive back with the host's warnings and closes its toast", async () => {
    const host = createClient();
    const toast = createToastHost();
    const warnings = [{ code: "agents.running", params: { count: 1 }, message: "1 agent." }];

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    host.finishArchive("a", { error: "1 agent.", warnings });

    await expect(archive).rejects.toBeInstanceOf(WorkspaceArchiveBlockedError);
    expect({ toast: toast.shownTestID, row: storedWorkspace("a") }).toEqual({
      toast: null,
      row: workspace("a"),
    });
  });

  it("restores only the failed workspace on partial failure and keeps undo open when surfacing the error", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b", { error: "busy" });
    const { failures, showPartialFailure } = await batch;

    expect(failures).toHaveLength(1);
    expect(failures[0]?.workspace.workspaceId).toBe("b");
    expect(storedWorkspace("a")).toBeUndefined();
    expect(storedWorkspace("b")).toEqual(workspace("b"));

    // Updating the toast with the partial-failure error must not dismiss Undo or commit "a".
    expect(showPartialFailure("busy")).toBe(true);
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      committed,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      committed: [],
    });

    expect(undoLatestWorkspaceArchive()).toBe(true);
    expect({ undoA: host.undoRequested("a"), undoB: host.undoRequested("b") }).toEqual({
      undoA: true,
      undoB: false,
    });
    expect(committed).toEqual([]);
  });

  it("commits surviving workspaces once a partial-failure undo toast times out", async () => {
    const host = createClient();
    const toast = createToastHost();
    const committed: string[] = [];

    const batch = archiveWorkspacesWithUndo({
      entries: [
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "a" },
          onArchiveCommitted: () => committed.push("a"),
        },
        {
          client: host.client,
          workspace: { serverId: SERVER_ID, workspaceId: "b" },
          onArchiveCommitted: () => committed.push("b"),
        },
      ],
      toast: toast.api,
    });

    host.finishArchive("a");
    host.finishArchive("b", { error: "busy" });
    const { showPartialFailure } = await batch;

    expect(showPartialFailure("busy")).toBe(true);
    expect(committed).toEqual([]);

    toast.timeOut();
    expect(committed).toEqual(["a"]);
    expect(undoLatestWorkspaceArchive()).toBe(false);
  });

  it("combines partialFailure and directoryLeftBehind in one batch without overwriting or downgrading error", async () => {
    const host = createClient();
    const toast = createToastHost();
    const entry = (workspaceId: string) => ({
      client: host.client,
      workspace: { serverId: SERVER_ID, workspaceId },
      onArchiveCommitted: () => {},
    });

    // Order 1: directoryLeftBehind arrives first, then showPartialFailure is called.
    const firstBatch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    host.finishArchive("b", { error: "busy" });
    const firstResult = await firstBatch;
    expect(firstResult.showPartialFailure("busy")).toBe(true);
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      message: "busy\nWorkspace archived. Its folder is still on disk: /repo/project/a",
    });
    toast.timeOut();

    // Order 2: showPartialFailure is set first, then another entry finishes with directoryLeftBehind.
    getHostRuntimeStore().acceptWorkspaceSnapshots(SERVER_ID, [
      workspace("a"),
      workspace("b"),
      workspace("c"),
    ]);
    const secondBatch = archiveWorkspacesWithUndo({
      entries: [entry("a"), entry("b")],
      toast: toast.api,
    });
    host.finishArchive("a");
    host.finishArchive("b", { error: "disk full" });
    const secondResult = await secondBatch;
    expect(secondResult.showPartialFailure("disk full")).toBe(true);
    const joined = secondResult.archiveMore([entry("c")]);
    host.finishArchive("c", { directoryLeftBehind: { path: "/repo/project/c", reason: "EBUSY" } });
    await joined;
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "error",
      message: "disk full\nWorkspace archived. Its folder is still on disk: /repo/project/c",
    });
  });

  it("isolates undo toasts and deferred folder notices across separate toast hosts", async () => {
    const host = createClient();
    const sidebarToast = createToastHost();
    const appShellToast = createToastHost();

    // Sidebar opens archive "a", then supersedes it with "b" so "a" is closed while "b" owns sidebarToast.
    const sidebarFirst = startArchive({
      host,
      toast: sidebarToast,
      workspaceId: "a",
      committed: [],
    });
    const sidebarSecond = startArchive({
      host,
      toast: sidebarToast,
      workspaceId: "b",
      committed: [],
    });
    // App shell opens its own archive "c" on appShellToast.
    const appShellArchive = startArchive({
      host,
      toast: appShellToast,
      workspaceId: "c",
      committed: [],
    });

    // "a" finishes late with a folder left behind -> held on sidebarToast (not shown yet).
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await sidebarFirst;

    // "b" finishes with a folder left behind -> still owns sidebarToast even though appShellToast opened later!
    host.finishArchive("b", { directoryLeftBehind: { path: "/repo/project/b", reason: "EBUSY" } });
    await sidebarSecond;

    expect({
      sidebar: {
        toast: sidebarToast.shownTestID,
        variant: sidebarToast.shownVariant,
        message: sidebarToast.shownMessage,
      },
      appShell: {
        toast: appShellToast.shownTestID,
        variant: appShellToast.shownVariant,
        message: appShellToast.shownMessage,
      },
    }).toEqual({
      sidebar: {
        toast: "workspace-archived-toast",
        variant: "warning",
        message: "Workspace archived. Its folder is still on disk: /repo/project/b",
      },
      appShell: {
        toast: "workspace-archived-toast",
        variant: "default",
        message: null,
      },
    });

    // Closing appShellToast's Undo must NOT flush sidebarToast's held note or clobber sidebarToast.
    host.finishArchive("c");
    await appShellArchive;
    appShellToast.timeOut();
    expect(appShellToast.shownMessage).toBeNull();
    expect(sidebarToast.shownTestID).toBe("workspace-archived-toast");

    // Closing sidebarToast's Undo flushes sidebarToast's held note on sidebarToast with readable duration.
    sidebarToast.timeOut();
    expect({
      variant: sidebarToast.shownVariant,
      message: sidebarToast.shownMessage,
      durationMs: sidebarToast.shownDurationMs,
    }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });

  it("gives standalone and held directoryLeftBehind notices an explicit readable duration (>= 5000ms)", async () => {
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    toast.timeOut();
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    expect(toast.shownDurationMs).toBeGreaterThanOrEqual(5000);
  });

  it("re-surfaces a directoryLeftBehind arriving near the end of the Undo window once Undo closes", async () => {
    vi.useFakeTimers();
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    vi.advanceTimersByTime(5900);
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      toast: "workspace-archived-toast",
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
    });

    // When the Undo window expires 100ms later, the late notice gets its own readable 5s toast.
    toast.timeOut();
    expect({
      toast: toast.shownTestID,
      variant: toast.shownVariant,
      message: toast.shownMessage,
      durationMs: toast.shownDurationMs,
    }).toEqual({
      toast: null,
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });

  it("does not overwrite a replacing error toast with a late folder warning, and shows the warning after the error dismisses", async () => {
    vi.useFakeTimers();
    const host = createClient();
    const toast = createToastHost();

    const archive = startArchive({ host, toast, workspaceId: "a", committed: [] });
    vi.advanceTimersByTime(5900);
    host.finishArchive("a", { directoryLeftBehind: { path: "/repo/project/a", reason: "EBUSY" } });
    await archive;

    // Another action reports an error on the same toast host, replacing the Undo toast.
    toast.api.error("Host disconnected");
    expect({
      variant: toast.shownVariant,
      message: toast.shownMessage,
    }).toEqual({
      variant: "error",
      message: "Host disconnected",
    });

    // Once the error toast dismisses, the queued folder warning appears for a full 5s.
    toast.timeOut();
    expect({
      variant: toast.shownVariant,
      message: toast.shownMessage,
      durationMs: toast.shownDurationMs,
    }).toEqual({
      variant: "warning",
      message: "Workspace archived. Its folder is still on disk: /repo/project/a",
      durationMs: 5000,
    });
  });
});
