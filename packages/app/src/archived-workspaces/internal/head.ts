import { useEffect } from "react";
import { ArchivedWorkspaceHead, type CollectionState } from "@getpaseo/client";
import type { ArchivedWorkspaceHeadItem, ArchiveHeadMeta } from "@getpaseo/protocol/messages";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useHosts } from "@/runtime/host-runtime";
import {
  createHostSyncStore,
  hostRuntimeSyncHost,
  type HostSyncConnection,
  type HostSyncStore,
} from "@/sync";
import { fromPayload, type ArchivedWorkspace } from "./hosts";

// Each host's latest archived workspaces, synced and held while the app is in the foreground, so
// a search matches them on the keystroke and a list opens on them without asking the host.

export type WorkspaceHeadStore = HostSyncStore<
  CollectionState<ArchivedWorkspaceHeadItem, ArchiveHeadMeta>
>;

/** Where a host's archive continues past its head. */
export interface ArchiveCursor {
  archivedAt: string;
  workspaceId: string;
}

export interface HeadRow {
  workspace: ArchivedWorkspace;
  background: boolean;
  cursor: ArchiveCursor;
}

export interface WorkspaceHeadView {
  /** Latest archive first. */
  rows: readonly HeadRow[];
  meta: ArchiveHeadMeta;
}

export function createWorkspaceHead(connection: HostSyncConnection): WorkspaceHeadStore {
  return createHostSyncStore({
    host: connection,
    resource: ArchivedWorkspaceHead,
    args: {},
    // COMPAT(archiveHeads): added in v0.21.3, remove gate after 2027-06-13.
    feature: "archiveHeads",
    active: true,
  });
}

const views = new WeakMap<object, WorkspaceHeadView>();
const rows = new WeakMap<ArchivedWorkspaceHeadItem, HeadRow>();

function rowOf(serverId: string, item: ArchivedWorkspaceHeadItem): HeadRow {
  let row = rows.get(item);
  if (!row) {
    row = {
      workspace: fromPayload(serverId, item),
      background: item.background,
      cursor: { archivedAt: item.archivedAt, workspaceId: item.workspaceId },
    };
    rows.set(item, row);
  }
  return row;
}

/**
 * The head as last received, stale or current. Null when the host has sent none: it cannot, or
 * has not yet. A row is the same object until the host changes it.
 */
export function readWorkspaceHead(
  serverId: string,
  head: WorkspaceHeadStore,
): WorkspaceHeadView | null {
  const data = head.getSnapshot().data;
  if (!data) return null;
  let view = views.get(data);
  if (!view) {
    view = { rows: data.items.map((item) => rowOf(serverId, item)), meta: data.meta };
    views.set(data, view);
  }
  return view;
}

const heads = new Map<string, WorkspaceHeadStore>();

/** The host's head. Held only while someone subscribes. */
export function workspaceHeadOf(serverId: string): WorkspaceHeadStore {
  let head = heads.get(serverId);
  if (!head) {
    head = createWorkspaceHead(hostRuntimeSyncHost(serverId));
    heads.set(serverId, head);
  }
  return head;
}

const headListeners = new Set<() => void>();

/** Calls `listener` when a held head changes. Holds nothing itself. */
export function onWorkspaceHeadsChange(listener: () => void): () => void {
  headListeners.add(listener);
  return () => {
    headListeners.delete(listener);
  };
}

function notifyHeadListeners(): void {
  for (const listener of Array.from(headListeners)) listener();
}

const NO_SERVER_IDS = "";

/**
 * Keeps every host's head synced while the app is in the foreground. A host that reconnects
 * catches up from its cursor; meanwhile its last head stays readable as `stale`. Mount once.
 */
export function useHoldArchivedWorkspaceHeads(): void {
  const visible = useAppVisible();
  const serverIds = useHosts()
    .map((host) => host.serverId)
    .join("\n");
  useEffect(() => {
    if (!visible || serverIds === NO_SERVER_IDS) return;
    const releases = serverIds
      .split("\n")
      .map((serverId) => workspaceHeadOf(serverId).subscribe(() => notifyHeadListeners()));
    return () => {
      for (const release of releases) release();
    };
  }, [serverIds, visible]);
}
