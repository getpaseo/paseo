import { buildDaemonUploadAttachmentId } from "@/attachments/utils";
import type { UserMessageImageAttachment } from "@/types/stream";
import {
  NEW_WORKSPACE_PICKER_ATTACHMENT_OWNER,
  type AttachmentMetadata,
  type UserComposerAttachment,
} from "@/attachments/types";
import { PluginResourceComposerAttachmentSchema } from "@/plugins/attachments";
import { AgentAttachmentSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";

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
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function countOwnKeys(obj: Record<string, unknown>): number {
  let count = 0;
  for (const key in obj) {
    if (hasOwn(obj, key)) {
      count += 1;
    }
  }
  return count;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isUploadedFile(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    value.type === "uploaded_file" &&
    typeof value.id === "string" &&
    typeof value.fileName === "string" &&
    typeof value.mimeType === "string" &&
    isNonNegativeSafeInt(value.size) &&
    typeof value.path === "string" &&
    countOwnKeys(value) === 6
  );
}

function isWorkspaceFileSelection(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.kind === "whole_file") {
    return countOwnKeys(value) === 1;
  }
  if (value.kind === "line_range") {
    return (
      isPositiveSafeInt(value.startLine) &&
      isPositiveSafeInt(value.endLine) &&
      countOwnKeys(value) === 3
    );
  }
  return false;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isStringArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

const OPTIONAL_FORGE_STRING_KEYS = ["forge", "projectPath", "updatedAt"] as const;
const OPTIONAL_FORGE_NULLABLE_STRING_KEYS = ["baseRefName", "headRefName"] as const;

function isForgeItem(value: unknown, expectedKind: "issue" | "change_request"): boolean {
  if (!isPlainObject(value)) return false;
  if (
    value.kind !== expectedKind ||
    !isFiniteNumber(value.number) ||
    typeof value.title !== "string" ||
    typeof value.url !== "string" ||
    typeof value.state !== "string" ||
    (value.body !== null && typeof value.body !== "string") ||
    !isStringArray(value.labels)
  ) {
    return false;
  }
  let expectedKeys = 7;
  for (const key of OPTIONAL_FORGE_STRING_KEYS) {
    if (hasOwn(value, key)) {
      if (!isOptionalString(value[key])) return false;
      expectedKeys += 1;
    }
  }
  for (const key of OPTIONAL_FORGE_NULLABLE_STRING_KEYS) {
    if (hasOwn(value, key)) {
      if (!isOptionalNullableString(value[key])) return false;
      expectedKeys += 1;
    }
  }
  return countOwnKeys(value) === expectedKeys;
}

export function isAttachmentMetadata(value: unknown): value is AttachmentMetadata {
  if (!isPlainObject(value)) return false;
  if (
    typeof value.id !== "string" ||
    typeof value.mimeType !== "string" ||
    (value.storageType !== "web-indexeddb" &&
      value.storageType !== "desktop-file" &&
      value.storageType !== "native-file") ||
    typeof value.storageKey !== "string" ||
    !isFiniteNumber(value.createdAt)
  ) {
    return false;
  }
  let expectedKeys = 5;
  if (hasOwn(value, "fileName")) {
    if (!isOptionalNullableString(value.fileName)) {
      return false;
    }
    expectedKeys += 1;
  }
  if (hasOwn(value, "byteSize")) {
    if (
      value.byteSize !== undefined &&
      value.byteSize !== null &&
      !isFiniteNumber(value.byteSize)
    ) {
      return false;
    }
    expectedKeys += 1;
  }
  return countOwnKeys(value) === expectedKeys;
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

function isGithubPrAttachment(value: Record<string, unknown>): boolean {
  if (!isForgeItem(value.item, "change_request")) return false;
  let expectedKeys = 2;
  if (hasOwn(value, "owner")) {
    if (value.owner !== undefined && value.owner !== NEW_WORKSPACE_PICKER_ATTACHMENT_OWNER) {
      return false;
    }
    expectedKeys += 1;
  }
  return countOwnKeys(value) === expectedKeys;
}

export function isUserComposerAttachment(value: unknown): value is UserComposerAttachment {
  if (!isPlainObject(value)) return false;
  switch (value.kind) {
    case "image":
      return countOwnKeys(value) === 2 && isAttachmentMetadata(value.metadata);
    case "file":
      return countOwnKeys(value) === 2 && isUploadedFile(value.attachment);
    case "workspace_file":
      return (
        countOwnKeys(value) === 3 &&
        typeof value.path === "string" &&
        isWorkspaceFileSelection(value.selection)
      );
    case "forge_issue":
    case "github_issue":
      return countOwnKeys(value) === 2 && isForgeItem(value.item, "issue");
    case "forge_change_request":
      return countOwnKeys(value) === 2 && isForgeItem(value.item, "change_request");
    case "github_pr":
      return isGithubPrAttachment(value);
    case "plugin_resource":
      return PluginResourceComposerAttachmentSchema.safeParse(value).success;
    case "agent_attachment":
      return countOwnKeys(value) === 2 && AgentAttachmentSchema.safeParse(value.attachment).success;
    default:
      return false;
  }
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
  if (!isPlainObject(value)) return false;
  if (typeof value.text !== "string" || !Array.isArray(value.attachments)) {
    return false;
  }
  let expectedKeys = 2;
  if (hasOwn(value, "cwd")) {
    if (value.cwd !== undefined && typeof value.cwd !== "string") {
      return false;
    }
    expectedKeys += 1;
  }
  if (countOwnKeys(value) !== expectedKeys) {
    return false;
  }
  const attachments = value.attachments;
  for (let i = 0; i < attachments.length; i += 1) {
    if (!isUserComposerAttachment(attachments[i])) {
      return false;
    }
  }
  return true;
}

export function isCanonicalDraftRecord(value: unknown): value is DraftRecord {
  if (!isPlainObject(value)) return false;
  if (
    (value.lifecycle !== "active" &&
      value.lifecycle !== "abandoned" &&
      value.lifecycle !== "sent") ||
    !isFiniteNumber(value.updatedAt) ||
    !isPositiveSafeInt(value.version)
  ) {
    return false;
  }
  return countOwnKeys(value) === 4 && isCanonicalDraftInput(value.input);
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
    attachments:
      record.input.attachments.length === 0
        ? []
        : record.input.attachments.map(normalizeComposerAttachment),
  };
}

const EMPTY_IMAGE_IDS: readonly string[] = [];
const draftRecordImageIdsCache = new WeakMap<DraftRecord, readonly string[]>();
const draftsImageIdsCache = new WeakMap<Record<string, DraftRecord>, readonly string[]>();

function getDraftRecordImageIds(record: DraftRecord): readonly string[] {
  if (record.lifecycle !== "active") {
    return EMPTY_IMAGE_IDS;
  }
  const input = record.input;
  if (
    typeof input !== "object" ||
    input === null ||
    !Array.isArray(input.attachments) ||
    input.attachments.length === 0
  ) {
    return EMPTY_IMAGE_IDS;
  }
  const cached = draftRecordImageIdsCache.get(record);
  if (cached !== undefined) {
    return cached;
  }
  if (!isCanonicalDraftInput(input)) {
    draftRecordImageIdsCache.set(record, EMPTY_IMAGE_IDS);
    return EMPTY_IMAGE_IDS;
  }
  let ids: string[] | undefined;
  for (let i = 0; i < input.attachments.length; i += 1) {
    const attachment = input.attachments[i];
    if (attachment.kind === "image") {
      if (!ids) ids = [];
      ids.push(attachment.metadata.id);
    }
  }
  const result = ids ?? EMPTY_IMAGE_IDS;
  draftRecordImageIdsCache.set(record, result);
  return result;
}

export function collectReferencedAttachmentIdsFromState(state: DraftStoreState): Set<string> {
  const referencedIds = new Set<string>();

  const cachedDraftIds = draftsImageIdsCache.get(state.drafts);
  if (cachedDraftIds !== undefined) {
    for (let i = 0; i < cachedDraftIds.length; i += 1) {
      referencedIds.add(cachedDraftIds[i]);
    }
  } else {
    let collected: string[] | undefined;
    for (const draftKey in state.drafts) {
      if (!hasOwn(state.drafts, draftKey)) continue;
      const ids = getDraftRecordImageIds(state.drafts[draftKey]);
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        referencedIds.add(id);
        if (!collected) collected = [];
        collected.push(id);
      }
    }
    draftsImageIdsCache.set(state.drafts, collected ?? EMPTY_IMAGE_IDS);
  }

  const modalRecord = state.createModalDraft;
  if (modalRecord) {
    const ids = getDraftRecordImageIds(modalRecord);
    for (let i = 0; i < ids.length; i += 1) {
      referencedIds.add(ids[i]);
    }
  }

  return referencedIds;
}

const earliestFinalizedAtCache = new WeakMap<Record<string, DraftRecord>, number>();

export function pruneFinalizedDraftRecords(input: {
  drafts: Record<string, DraftRecord>;
  nowMs: number;
}): Record<string, DraftRecord> {
  const { drafts, nowMs } = input;
  const cachedEarliest = earliestFinalizedAtCache.get(drafts);
  if (cachedEarliest !== undefined && nowMs - cachedEarliest < FINALIZED_DRAFT_TTL_MS) {
    return drafts;
  }

  let earliestFinalizedAt = Infinity;
  let hasPrunable = false;
  for (const draftKey in drafts) {
    if (!hasOwn(drafts, draftKey)) continue;
    const record = drafts[draftKey];
    if (record.lifecycle !== "active") {
      if (record.updatedAt < earliestFinalizedAt) {
        earliestFinalizedAt = record.updatedAt;
      }
      if (nowMs - record.updatedAt >= FINALIZED_DRAFT_TTL_MS) {
        hasPrunable = true;
      }
    }
  }

  if (!hasPrunable) {
    earliestFinalizedAtCache.set(drafts, earliestFinalizedAt);
    return drafts;
  }

  let nextEarliestFinalizedAt = Infinity;
  const next: Record<string, DraftRecord> = {};
  for (const draftKey in drafts) {
    if (!hasOwn(drafts, draftKey)) continue;
    const record = drafts[draftKey];
    if (record.lifecycle !== "active") {
      if (nowMs - record.updatedAt >= FINALIZED_DRAFT_TTL_MS) {
        continue;
      }
      if (record.updatedAt < nextEarliestFinalizedAt) {
        nextEarliestFinalizedAt = record.updatedAt;
      }
    }
    next[draftKey] = record;
  }
  earliestFinalizedAtCache.set(next, nextEarliestFinalizedAt);
  return next;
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

  if (!draftsChanged && !createModalChanged) {
    return local;
  }
  return {
    drafts: nextDrafts,
    createModalDraft: nextCreateModalDraft,
  };
}

type StreamImage = Readonly<Pick<UserMessageImageAttachment, "id" | "storageType">>;

export interface StreamItemLike {
  readonly kind: string;
  readonly images?: readonly StreamImage[];
}

export interface SessionStreamsLike {
  readonly agentStreamTail: ReadonlyMap<string, readonly StreamItemLike[]>;
  readonly agentStreamHead: ReadonlyMap<string, readonly StreamItemLike[]>;
}

const EMPTY_STREAM_IMAGES: readonly StreamImage[] = [];
const streamItemImagesCache = new WeakMap<readonly StreamItemLike[], readonly StreamImage[]>();
const streamMapImagesCache = new WeakMap<
  ReadonlyMap<string, readonly StreamItemLike[]>,
  readonly StreamImage[]
>();
const sessionsImageIdsCache = new WeakMap<Record<string, SessionStreamsLike>, readonly string[]>();

function getStreamItemImages(stream: readonly StreamItemLike[]): readonly StreamImage[] {
  if (stream.length === 0) {
    return EMPTY_STREAM_IMAGES;
  }
  const cached = streamItemImagesCache.get(stream);
  if (cached !== undefined) {
    return cached;
  }
  let images: StreamImage[] | undefined;
  for (let i = 0; i < stream.length; i += 1) {
    const item = stream[i];
    if (item.kind !== "user_message" || !item.images || item.images.length === 0) {
      continue;
    }
    for (let j = 0; j < item.images.length; j += 1) {
      if (!images) images = [];
      images.push(item.images[j]);
    }
  }
  const result = images ?? EMPTY_STREAM_IMAGES;
  streamItemImagesCache.set(stream, result);
  return result;
}

function getStreamMapImages(
  streams: ReadonlyMap<string, readonly StreamItemLike[]>,
): readonly StreamImage[] {
  if (streams.size === 0) {
    return EMPTY_STREAM_IMAGES;
  }
  const cached = streamMapImagesCache.get(streams);
  if (cached !== undefined) {
    return cached;
  }
  let images: StreamImage[] | undefined;
  for (const stream of streams.values()) {
    const streamImages = getStreamItemImages(stream);
    for (let i = 0; i < streamImages.length; i += 1) {
      if (!images) images = [];
      images.push(streamImages[i]);
    }
  }
  const result = images ?? EMPTY_STREAM_IMAGES;
  streamMapImagesCache.set(streams, result);
  return result;
}

function appendScopedStreamImageIds(
  images: readonly StreamImage[],
  serverId: string,
  ids: string[],
): void {
  for (const image of images) {
    ids.push(image.id);
    // A stream cache can be shared across servers, but upload IDs cannot.
    if (image.storageType === "daemon-upload") {
      ids.push(buildDaemonUploadAttachmentId(serverId, image.id));
    }
  }
}

export function collectSessionsUserImageIds(
  sessions: Record<string, SessionStreamsLike>,
  referencedIds: Set<string>,
): void {
  let cached = sessionsImageIdsCache.get(sessions);
  if (cached === undefined) {
    const ids: string[] = [];
    for (const serverId in sessions) {
      if (!hasOwn(sessions, serverId)) continue;
      const session = sessions[serverId];
      appendScopedStreamImageIds(getStreamMapImages(session.agentStreamTail), serverId, ids);
      appendScopedStreamImageIds(getStreamMapImages(session.agentStreamHead), serverId, ids);
    }
    cached = ids;
    sessionsImageIdsCache.set(sessions, cached);
  }
  for (let i = 0; i < cached.length; i += 1) {
    referencedIds.add(cached[i]);
  }
}
