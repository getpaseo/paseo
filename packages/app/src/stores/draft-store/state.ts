import equal from "fast-deep-equal";
import {
  NEW_WORKSPACE_PICKER_ATTACHMENT_OWNER,
  type AttachmentMetadata,
  type UserComposerAttachment,
} from "@/attachments/types";
import { PluginResourceComposerAttachmentSchema } from "@/plugins/attachments";
import { AgentAttachmentSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export const DRAFT_STORE_VERSION = 5;
export const FINALIZED_DRAFT_TTL_MS = 5 * 60 * 1000;

export interface LegacyDraftImage {
  uri: string;
  mimeType?: string;
}

export type PersistedDraftImage = AttachmentMetadata | LegacyDraftImage;

export interface DraftInput {
  text: string;
  attachments: UserComposerAttachment[];
}

export type DraftLifecycleState = "active" | "abandoned" | "sent";

export type CanonicalDraftInput = DraftInput;

export interface DraftRecord {
  input: CanonicalDraftInput;
  lifecycle: DraftLifecycleState;
  updatedAt: number;
  version: number;
}

/** A sent or abandoned draft keeps its record, and its text must not come back. */
export function activeDraftText(record: DraftRecord | undefined): string {
  return record?.lifecycle === "active" ? record.input.text : "";
}

export function editDraftRecordText(
  record: DraftRecord | undefined,
  text: string,
  now: number,
): DraftRecord {
  if (
    record?.input.text === text &&
    (record.lifecycle === "active" || record.lifecycle === "abandoned")
  )
    return record;
  const attachments = record?.lifecycle === "active" ? record.input.attachments : [];
  return {
    input: { text, attachments },
    lifecycle: text.length > 0 || attachments.length > 0 ? "active" : "abandoned",
    updatedAt: now,
    version: (record?.version ?? 0) + 1,
  };
}

export interface DraftStoreState {
  drafts: Record<string, DraftRecord>;
  createModalDraft: DraftRecord | null;
  metadataByDraftKey?: Record<string, Record<string, JsonValue>>;
  metadataVersionByDraftKey?: Record<string, number>;
  creationIdByDraftKey?: Record<string, string | null>;
  creationVersionByDraftKey?: Record<string, number>;
}

export const AttachmentMetadataSchema = z.strictObject({
  id: z.string(),
  mimeType: z.string(),
  storageType: z.enum(["web-indexeddb", "desktop-file", "native-file"]),
  storageKey: z.string(),
  fileName: z.string().nullable().optional(),
  byteSize: z.number().nullable().optional(),
  createdAt: z.number(),
}) satisfies z.ZodType<AttachmentMetadata>;
export const LegacyDraftImageSchema: z.ZodType<LegacyDraftImage> = z.strictObject({
  uri: z.string(),
  mimeType: z.string().optional(),
});
const UploadedFileSchema = z.strictObject({
  type: z.literal("uploaded_file"),
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  path: z.string(),
});
const ForgeItemFields = {
  forge: z.string().optional(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  body: z.string().nullable(),
  labels: z.array(z.string()),
  projectPath: z.string().optional(),
  baseRefName: z.string().nullable().optional(),
  headRefName: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
};
const IssueItemSchema = z.strictObject({ kind: z.literal("issue"), ...ForgeItemFields });
const ChangeRequestItemSchema = z.strictObject({
  kind: z.literal("change_request"),
  ...ForgeItemFields,
});
export const UserComposerAttachmentSchema: z.ZodType<UserComposerAttachment> = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ kind: z.literal("image"), metadata: AttachmentMetadataSchema }),
    z.strictObject({ kind: z.literal("file"), attachment: UploadedFileSchema }),
    z.strictObject({
      kind: z.literal("workspace_file"),
      path: z.string(),
      selection: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("whole_file") }),
        z.strictObject({
          kind: z.literal("line_range"),
          startLine: z.number().int().positive(),
          endLine: z.number().int().positive(),
        }),
      ]),
    }),
    z.strictObject({ kind: z.literal("forge_issue"), item: IssueItemSchema }),
    z.strictObject({ kind: z.literal("forge_change_request"), item: ChangeRequestItemSchema }),
    z.strictObject({ kind: z.literal("github_issue"), item: IssueItemSchema }),
    PluginResourceComposerAttachmentSchema,
    z.strictObject({ kind: z.literal("agent_attachment"), attachment: AgentAttachmentSchema }),
    z.strictObject({
      kind: z.literal("github_pr"),
      item: ChangeRequestItemSchema,
      owner: z.literal(NEW_WORKSPACE_PICKER_ATTACHMENT_OWNER).optional(),
    }),
  ],
);
export const CanonicalDraftInputSchema = z.strictObject({
  text: z.string(),
  attachments: z.array(UserComposerAttachmentSchema),
  // COMPAT(draft-cwd): accept legacy persisted drafts that include cwd. Stop accepting after 2026-11-09.
  cwd: z.string().optional(),
});
const DraftRecordSchema: z.ZodType<DraftRecord> = z.strictObject({
  input: CanonicalDraftInputSchema,
  lifecycle: z.enum(["active", "abandoned", "sent"]),
  updatedAt: z.number(),
  version: z.number().int().positive(),
});
export const DraftStoreStateSchema: z.ZodType<DraftStoreState> = z.strictObject({
  drafts: z.record(z.string(), DraftRecordSchema),
  createModalDraft: DraftRecordSchema.nullable(),
  metadataByDraftKey: z.record(z.string(), z.record(z.string(), z.json())).optional(),
  metadataVersionByDraftKey: z.record(z.string(), z.number().int().nonnegative()).optional(),
  creationIdByDraftKey: z.record(z.string(), z.string().nullable()).optional(),
  creationVersionByDraftKey: z.record(z.string(), z.number().int().nonnegative()).optional(),
});

export function isAttachmentMetadata(value: unknown): value is AttachmentMetadata {
  return AttachmentMetadataSchema.safeParse(value).success;
}

export function isLegacyDraftImage(value: unknown): value is LegacyDraftImage {
  return LegacyDraftImageSchema.safeParse(value).success;
}

export function normalizeAttachmentMetadata(image: AttachmentMetadata): AttachmentMetadata {
  return {
    id: image.id,
    mimeType: image.mimeType,
    storageType: image.storageType,
    storageKey: image.storageKey,
    createdAt: image.createdAt,
    ...(typeof image.fileName === "string" || image.fileName === null
      ? { fileName: image.fileName }
      : {}),
    ...(typeof image.byteSize === "number" || image.byteSize === null
      ? { byteSize: image.byteSize }
      : {}),
  };
}

export function isUserComposerAttachment(value: unknown): value is UserComposerAttachment {
  return UserComposerAttachmentSchema.safeParse(value).success;
}

export function normalizeComposerAttachment(
  attachment: UserComposerAttachment,
): UserComposerAttachment {
  if (attachment.kind === "image") {
    return {
      kind: "image",
      metadata: normalizeAttachmentMetadata(attachment.metadata),
    };
  }
  if (attachment.kind === "workspace_file") {
    return {
      kind: "workspace_file",
      path: attachment.path.trim().replace(/^\.\//, ""),
      selection: attachment.selection,
    };
  }
  return attachment;
}

export function isCanonicalDraftInput(value: unknown): value is CanonicalDraftInput {
  return CanonicalDraftInputSchema.safeParse(value).success;
}

export function toDraftInputIfReady(
  record: DraftRecord | null | undefined,
): DraftInput | undefined {
  if (!record) {
    return undefined;
  }
  if (record.lifecycle !== "active") {
    return undefined;
  }
  if (!isCanonicalDraftInput(record.input)) {
    return undefined;
  }
  return {
    text: record.input.text,
    attachments: record.input.attachments.map(normalizeComposerAttachment),
  };
}

export function collectReferencedAttachmentIdsFromState(state: DraftStoreState): Set<string> {
  const referencedIds = new Set<string>();

  for (const draftRecord of Object.values(state.drafts)) {
    if (draftRecord.lifecycle !== "active") {
      continue;
    }
    if (!isCanonicalDraftInput(draftRecord.input)) {
      continue;
    }
    for (const attachment of draftRecord.input.attachments) {
      if (attachment.kind === "image") {
        referencedIds.add(attachment.metadata.id);
      }
    }
  }

  const modalRecord = state.createModalDraft;
  if (modalRecord?.lifecycle === "active" && isCanonicalDraftInput(modalRecord.input)) {
    for (const attachment of modalRecord.input.attachments) {
      if (attachment.kind === "image") {
        referencedIds.add(attachment.metadata.id);
      }
    }
  }

  return referencedIds;
}

export function pruneFinalizedDraftRecords(input: {
  drafts: Record<string, DraftRecord>;
  nowMs: number;
}): Record<string, DraftRecord> {
  let changed = false;
  const next: Record<string, DraftRecord> = {};
  for (const [draftKey, record] of Object.entries(input.drafts)) {
    if (record.lifecycle !== "active" && input.nowMs - record.updatedAt >= FINALIZED_DRAFT_TTL_MS) {
      changed = true;
      continue;
    }
    next[draftKey] = record;
  }
  return changed ? next : input.drafts;
}

export function applyClearDraftRecord(input: {
  record: DraftRecord;
  lifecycle?: Exclude<DraftLifecycleState, "active">;
  nowMs: number;
}): DraftRecord | null {
  if (!input.lifecycle) {
    return null;
  }

  return {
    ...input.record,
    input: { text: "", attachments: [] },
    lifecycle: input.lifecycle,
    updatedAt: input.nowMs,
    version: input.record.version + 1,
  };
}

function isIncomingDraftRecordNewer(
  local: DraftRecord | null | undefined,
  incoming: DraftRecord,
): boolean {
  if (!local) {
    return true;
  }
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  return incoming.version > local.version;
}

/** A version without a value is a clear; omitted unversioned scopes are untouched. */
function mergeDraftMetadata(local: DraftStoreState, incoming: DraftStoreState) {
  let metadata = local.metadataByDraftKey;
  let versions = local.metadataVersionByDraftKey;
  const values = incoming.metadataByDraftKey;
  if (!values) return { metadata, versions };
  const localVersions = local.metadataVersionByDraftKey ?? {};
  const incomingVersions = incoming.metadataVersionByDraftKey ?? {};
  const keys = new Set([...Object.keys(values), ...Object.keys(incomingVersions)]);
  for (const key of keys) {
    const previousVersion = localVersions[key] ?? 0;
    const nextVersion = incomingVersions[key] ?? 0;
    if (nextVersion < previousVersion || (nextVersion === previousVersion && nextVersion > 0))
      continue;
    const value = values[key];
    if (value === undefined && nextVersion === 0) continue;
    if (!equal(metadata?.[key], value)) {
      if (!metadata || metadata === local.metadataByDraftKey)
        metadata = { ...local.metadataByDraftKey };
      if (value === undefined) delete metadata[key];
      else metadata[key] = value;
    }
    if (nextVersion > previousVersion) {
      if (!versions || versions === local.metadataVersionByDraftKey)
        versions = { ...local.metadataVersionByDraftKey };
      versions[key] = nextVersion;
    }
  }
  return { metadata, versions };
}

function mergeCreationOwners(local: DraftStoreState, incoming: DraftStoreState) {
  let owners = local.creationIdByDraftKey;
  let versions = local.creationVersionByDraftKey;
  for (const [key, id] of Object.entries(incoming.creationIdByDraftKey ?? {})) {
    const localVersion = local.creationVersionByDraftKey?.[key] ?? 0;
    const incomingVersion = incoming.creationVersionByDraftKey?.[key] ?? 0;
    const previous = local.creationIdByDraftKey?.[key];
    if (incomingVersion < localVersion) continue;
    if (previous !== undefined && incomingVersion === localVersion && id !== previous) {
      // COMPAT(creationOwnerVersions): added in v0.19.2, remove after 2027-06-06.
      // Unversioned snapshots cannot retire or replace an already known active owner.
      if (incomingVersion > 0 || previous !== null) continue;
    }
    if (id !== previous) {
      if (!owners || owners === local.creationIdByDraftKey)
        owners = { ...local.creationIdByDraftKey };
      owners[key] = id;
    }
    if (incomingVersion > localVersion) {
      if (!versions || versions === local.creationVersionByDraftKey)
        versions = { ...local.creationVersionByDraftKey };
      versions[key] = incomingVersion;
    }
  }
  return { owners, versions };
}

/**
 * Joins persisted draft state from another window with local state by taking the
 * newest record per draft key (including `"sent"` / `"abandoned"` tombstones).
 * Preserves local references when nothing newer arrived.
 */
export function mergeDraftStoreStates(
  local: DraftStoreState,
  incoming: DraftStoreState,
): DraftStoreState {
  let nextDrafts = local.drafts;
  let draftsChanged = false;
  for (const [draftKey, incomingRecord] of Object.entries(incoming.drafts)) {
    if (!isIncomingDraftRecordNewer(local.drafts[draftKey], incomingRecord)) {
      continue;
    }
    if (!draftsChanged) {
      nextDrafts = { ...local.drafts };
      draftsChanged = true;
    }
    nextDrafts[draftKey] = incomingRecord;
  }

  let nextCreateModalDraft = local.createModalDraft;
  let createModalChanged = false;
  if (
    incoming.createModalDraft &&
    isIncomingDraftRecordNewer(local.createModalDraft, incoming.createModalDraft)
  ) {
    nextCreateModalDraft = incoming.createModalDraft;
    createModalChanged = true;
  }

  const { metadata, versions: metadataVersions } = mergeDraftMetadata(local, incoming);
  const { owners, versions } = mergeCreationOwners(local, incoming);
  if (
    !draftsChanged &&
    !createModalChanged &&
    metadata === local.metadataByDraftKey &&
    metadataVersions === local.metadataVersionByDraftKey &&
    owners === local.creationIdByDraftKey &&
    versions === local.creationVersionByDraftKey
  ) {
    return local;
  }
  return {
    ...local,
    drafts: nextDrafts,
    createModalDraft: nextCreateModalDraft,
    ...(metadata ? { metadataByDraftKey: metadata } : {}),
    ...(metadataVersions ? { metadataVersionByDraftKey: metadataVersions } : {}),
    ...(owners ? { creationIdByDraftKey: owners } : {}),
    ...(versions ? { creationVersionByDraftKey: versions } : {}),
  };
}
