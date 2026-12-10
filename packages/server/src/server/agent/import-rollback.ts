import { isDeepStrictEqual } from "node:util";
import type { StoredAgentRecord } from "./agent-storage.js";

export interface ImportAttemptToken {
  readonly __importAttemptBrand?: never;
}

export interface ImportRollbackOptions {
  archivedRecord: StoredAgentRecord;
  targetWorkspaceId: string;
  labelPatch: Record<string, string | null>;
  importEpoch: number;
  unarchivedUpdatedAt?: string;
  importToken?: ImportAttemptToken;
}

export function revertImportOwnedFields(
  current: StoredAgentRecord,
  options: ImportRollbackOptions,
): StoredAgentRecord {
  const { archivedRecord, targetWorkspaceId, labelPatch } = options;
  const workspaceId =
    current.workspaceId === targetWorkspaceId ? archivedRecord.workspaceId : current.workspaceId;
  const labels = new Map(Object.entries(current.labels));
  let labelsChanged = false;
  for (const [key, importedValue] of Object.entries(labelPatch)) {
    const currentValue = labels.get(key) ?? null;
    if (currentValue !== importedValue) continue;
    const archivedValue = Object.hasOwn(archivedRecord.labels, key)
      ? archivedRecord.labels[key]
      : undefined;
    if (archivedValue === undefined) {
      labelsChanged = labels.delete(key) || labelsChanged;
    } else if (currentValue !== archivedValue) {
      labels.set(key, archivedValue);
      labelsChanged = true;
    }
  }
  if (workspaceId === current.workspaceId && !labelsChanged) return current;
  return {
    ...current,
    workspaceId,
    labels: labelsChanged ? Object.fromEntries(labels) : current.labels,
  };
}

export function reconcileImportRollbackArchive(
  current: StoredAgentRecord,
  options: ImportRollbackOptions,
  currentBeforeRollback: StoredAgentRecord,
  reverted: StoredAgentRecord | null,
  archivedAt: string,
): StoredAgentRecord {
  const { archivedRecord, unarchivedUpdatedAt } = options;
  const restoreTimestamp =
    currentBeforeRollback.updatedAt === unarchivedUpdatedAt &&
    reverted?.updatedAt === currentBeforeRollback.updatedAt &&
    (current.updatedAt === reverted.updatedAt || current.updatedAt === archivedAt) &&
    current.title === archivedRecord.title &&
    current.titleSource === archivedRecord.titleSource &&
    current.workspaceId === archivedRecord.workspaceId &&
    isDeepStrictEqual(current.nameHistory, archivedRecord.nameHistory) &&
    isDeepStrictEqual(current.metadata, archivedRecord.metadata) &&
    isDeepStrictEqual(current.labels, archivedRecord.labels);
  const updatedAt = restoreTimestamp ? archivedRecord.updatedAt : current.updatedAt;
  if (current.archivedAt === archivedAt && current.updatedAt === updatedAt) return current;
  return { ...current, archivedAt, updatedAt };
}
