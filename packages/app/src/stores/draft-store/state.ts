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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

const hasUrlCanParse = typeof URL === "function" && typeof URL.canParse === "function";

function isValidUrl(value: string): boolean {
  if (hasUrlCanParse) {
    return URL.canParse(value);
  }
  try {
    return Boolean(new URL(value));
  } catch {
    return false;
  }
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

function parsePluginSourceIcon(value: unknown): string | { svg: string } | null {
  if (isNonEmptyString(value)) {
    return value;
  }
  if (!isPlainObject(value) || !isNonEmptyString(value.svg)) {
    return null;
  }
  if (countOwnKeys(value) === 1) {
    return value as { svg: string };
  }
  return { svg: value.svg };
}

function parsePluginAttachmentItem(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.identifier !== "string" ||
    typeof value.title !== "string" ||
    typeof value.url !== "string" ||
    typeof value.text !== "string" ||
    typeof value.resourceType !== "string" ||
    !isValidUrl(value.url)
  ) {
    return null;
  }
  const hasSubtitle = hasOwn(value, "subtitle");
  if (hasSubtitle && !isOptionalString(value.subtitle)) {
    return null;
  }
  const expectedKeys = hasSubtitle ? 7 : 6;
  if (countOwnKeys(value) === expectedKeys) {
    return value;
  }
  return hasSubtitle
    ? {
        id: value.id,
        identifier: value.identifier,
        title: value.title,
        subtitle: value.subtitle,
        url: value.url,
        text: value.text,
        resourceType: value.resourceType,
      }
    : {
        id: value.id,
        identifier: value.identifier,
        title: value.title,
        url: value.url,
        text: value.text,
        resourceType: value.resourceType,
      };
}

function parsePluginResourceAttachment(
  value: Record<string, unknown>,
): UserComposerAttachment | null {
  if (
    !isNonEmptyString(value.pluginId) ||
    !isNonEmptyString(value.sourceId) ||
    !isNonEmptyString(value.sourceTitle)
  ) {
    return null;
  }
  const sourceIcon = parsePluginSourceIcon(value.sourceIcon);
  if (sourceIcon === null) {
    return null;
  }
  const item = parsePluginAttachmentItem(value.item);
  if (item === null) {
    return null;
  }
  if (countOwnKeys(value) === 6 && sourceIcon === value.sourceIcon && item === value.item) {
    return value as unknown as UserComposerAttachment;
  }
  return {
    kind: "plugin_resource",
    pluginId: value.pluginId,
    sourceId: value.sourceId,
    sourceTitle: value.sourceTitle,
    sourceIcon,
    item,
  } as unknown as UserComposerAttachment;
}

function parseExternalResourceAttachmentMetadata(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.provider !== "string" ||
    typeof value.providerLabel !== "string" ||
    typeof value.resourceType !== "string" ||
    typeof value.id !== "string" ||
    typeof value.identifier !== "string" ||
    typeof value.title !== "string" ||
    typeof value.url !== "string"
  ) {
    return null;
  }
  if (countOwnKeys(value) === 7) {
    return value;
  }
  return {
    provider: value.provider,
    providerLabel: value.providerLabel,
    resourceType: value.resourceType,
    id: value.id,
    identifier: value.identifier,
    title: value.title,
    url: value.url,
  };
}

function parseReviewContextLine(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  if (
    (value.oldLineNumber !== null && !isPositiveSafeInt(value.oldLineNumber)) ||
    (value.newLineNumber !== null && !isPositiveSafeInt(value.newLineNumber)) ||
    (value.type !== "add" && value.type !== "remove" && value.type !== "context") ||
    typeof value.content !== "string"
  ) {
    return null;
  }
  if (countOwnKeys(value) === 4) {
    return value;
  }
  return {
    oldLineNumber: value.oldLineNumber,
    newLineNumber: value.newLineNumber,
    type: value.type,
    content: value.content,
  };
}

function parseReviewComment(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  if (
    typeof value.filePath !== "string" ||
    (value.side !== "old" && value.side !== "new") ||
    !isPositiveSafeInt(value.lineNumber) ||
    typeof value.body !== "string" ||
    !isPlainObject(value.context)
  ) {
    return null;
  }
  const ctx = value.context;
  if (typeof ctx.hunkHeader !== "string" || !Array.isArray(ctx.lines)) {
    return null;
  }
  const targetLine = parseReviewContextLine(ctx.targetLine);
  if (targetLine === null) {
    return null;
  }

  let linesChanged = false;
  let parsedLines: unknown[] = ctx.lines;
  for (let i = 0; i < ctx.lines.length; i += 1) {
    const line = parseReviewContextLine(ctx.lines[i]);
    if (line === null) {
      return null;
    }
    if (line !== ctx.lines[i]) {
      if (!linesChanged) {
        parsedLines = ctx.lines.slice();
        linesChanged = true;
      }
      parsedLines[i] = line;
    }
  }

  const parsedContext =
    !linesChanged && targetLine === ctx.targetLine && countOwnKeys(ctx) === 3
      ? ctx
      : {
          hunkHeader: ctx.hunkHeader,
          targetLine,
          lines: parsedLines,
        };

  if (parsedContext === ctx && countOwnKeys(value) === 5) {
    return value;
  }
  return {
    filePath: value.filePath,
    side: value.side,
    lineNumber: value.lineNumber,
    body: value.body,
    context: parsedContext,
  };
}

function hasValidForgeAgentAttachmentCore(
  value: Record<string, unknown>,
  expectedMimeType: string,
): boolean {
  return (
    value.mimeType === expectedMimeType &&
    isPositiveSafeInt(value.number) &&
    typeof value.title === "string" &&
    typeof value.url === "string"
  );
}

function parseForgeChangeRequestAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!hasValidForgeAgentAttachmentCore(value, "application/paseo-forge-change-request")) {
    return null;
  }
  const hasForge = hasOwn(value, "forge");
  if (hasForge && !isOptionalString(value.forge)) return null;
  const hasBody = hasOwn(value, "body");
  if (hasBody && !isOptionalNullableString(value.body)) return null;
  const hasProjectPath = hasOwn(value, "projectPath");
  if (hasProjectPath && !isOptionalString(value.projectPath)) return null;
  const hasBaseRefName = hasOwn(value, "baseRefName");
  if (hasBaseRefName && !isOptionalNullableString(value.baseRefName)) return null;
  const hasHeadRefName = hasOwn(value, "headRefName");
  if (hasHeadRefName && !isOptionalNullableString(value.headRefName)) return null;

  const expectedKeys =
    5 +
    Number(hasForge) +
    Number(hasBody) +
    Number(hasProjectPath) +
    Number(hasBaseRefName) +
    Number(hasHeadRefName);
  if (hasForge && value.forge !== undefined && countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "forge_change_request",
    mimeType: "application/paseo-forge-change-request",
    forge: value.forge === undefined ? "github" : value.forge,
    number: value.number,
    title: value.title,
    url: value.url,
  };
  if (hasBody) out.body = value.body;
  if (hasProjectPath) out.projectPath = value.projectPath;
  if (hasBaseRefName) out.baseRefName = value.baseRefName;
  if (hasHeadRefName) out.headRefName = value.headRefName;
  return out;
}

function parseForgeIssueAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!hasValidForgeAgentAttachmentCore(value, "application/paseo-forge-issue")) {
    return null;
  }
  const hasForge = hasOwn(value, "forge");
  if (hasForge && !isOptionalString(value.forge)) return null;
  const hasBody = hasOwn(value, "body");
  if (hasBody && !isOptionalNullableString(value.body)) return null;
  const hasProjectPath = hasOwn(value, "projectPath");
  if (hasProjectPath && !isOptionalString(value.projectPath)) return null;

  const expectedKeys = 5 + Number(hasForge) + Number(hasBody) + Number(hasProjectPath);
  if (hasForge && value.forge !== undefined && countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "forge_issue",
    mimeType: "application/paseo-forge-issue",
    forge: value.forge === undefined ? "github" : value.forge,
    number: value.number,
    title: value.title,
    url: value.url,
  };
  if (hasBody) out.body = value.body;
  if (hasProjectPath) out.projectPath = value.projectPath;
  return out;
}

function parseGitHubPrAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!hasValidForgeAgentAttachmentCore(value, "application/github-pr")) {
    return null;
  }
  const hasBody = hasOwn(value, "body");
  if (hasBody && !isOptionalNullableString(value.body)) return null;
  const hasBaseRefName = hasOwn(value, "baseRefName");
  if (hasBaseRefName && !isOptionalNullableString(value.baseRefName)) return null;
  const hasHeadRefName = hasOwn(value, "headRefName");
  if (hasHeadRefName && !isOptionalNullableString(value.headRefName)) return null;

  const expectedKeys = 5 + Number(hasBody) + Number(hasBaseRefName) + Number(hasHeadRefName);
  if (countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "github_pr",
    mimeType: "application/github-pr",
    number: value.number,
    title: value.title,
    url: value.url,
  };
  if (hasBody) out.body = value.body;
  if (hasBaseRefName) out.baseRefName = value.baseRefName;
  if (hasHeadRefName) out.headRefName = value.headRefName;
  return out;
}

function parseGitHubIssueAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!hasValidForgeAgentAttachmentCore(value, "application/github-issue")) {
    return null;
  }
  const hasBody = hasOwn(value, "body");
  if (hasBody && !isOptionalNullableString(value.body)) return null;

  const expectedKeys = 5 + Number(hasBody);
  if (countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "github_issue",
    mimeType: "application/github-issue",
    number: value.number,
    title: value.title,
    url: value.url,
  };
  if (hasBody) out.body = value.body;
  return out;
}

function parseTextAgentAttachment(value: Record<string, unknown>): Record<string, unknown> | null {
  if (value.mimeType !== "text/plain" || typeof value.text !== "string") {
    return null;
  }
  const hasContextKind = hasOwn(value, "contextKind");
  if (hasContextKind && !isOptionalString(value.contextKind)) return null;
  const hasTitle = hasOwn(value, "title");
  if (hasTitle && !isOptionalNullableString(value.title)) return null;
  const hasExternalResource = hasOwn(value, "externalResource");
  let parsedExternalResource: unknown = value.externalResource;
  if (hasExternalResource && value.externalResource !== undefined) {
    parsedExternalResource = parseExternalResourceAttachmentMetadata(value.externalResource);
    if (parsedExternalResource === null) return null;
  }

  const keepContextKind = value.contextKind === "chat_history";
  const dropContextKind = hasContextKind && !keepContextKind;
  const expectedKeys = 3 + Number(hasContextKind) + Number(hasTitle) + Number(hasExternalResource);
  if (
    !dropContextKind &&
    parsedExternalResource === value.externalResource &&
    countOwnKeys(value) === expectedKeys
  ) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "text",
    mimeType: "text/plain",
    text: value.text,
  };
  if (hasTitle) out.title = value.title;
  if (hasExternalResource) out.externalResource = parsedExternalResource;
  if (keepContextKind) out.contextKind = "chat_history";
  return out;
}

function parseReviewAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (
    value.mimeType !== "application/paseo-review" ||
    typeof value.cwd !== "string" ||
    (value.mode !== "uncommitted" && value.mode !== "base" && value.mode !== "all") ||
    !Array.isArray(value.comments)
  ) {
    return null;
  }
  const hasBaseRef = hasOwn(value, "baseRef");
  if (hasBaseRef && !isOptionalNullableString(value.baseRef)) return null;

  let commentsChanged = false;
  let parsedComments: unknown[] = value.comments;
  for (let i = 0; i < value.comments.length; i += 1) {
    const comment = parseReviewComment(value.comments[i]);
    if (comment === null) return null;
    if (comment !== value.comments[i]) {
      if (!commentsChanged) {
        parsedComments = value.comments.slice();
        commentsChanged = true;
      }
      parsedComments[i] = comment;
    }
  }

  const expectedKeys = 5 + Number(hasBaseRef);
  if (!commentsChanged && countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "review",
    mimeType: "application/paseo-review",
    cwd: value.cwd,
    mode: value.mode,
    comments: parsedComments,
  };
  if (hasBaseRef) out.baseRef = value.baseRef;
  return out;
}

function parseUploadedFileAgentAttachment(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  if (
    typeof value.id !== "string" ||
    typeof value.fileName !== "string" ||
    typeof value.mimeType !== "string" ||
    !isNonNegativeSafeInt(value.size) ||
    typeof value.path !== "string"
  ) {
    return null;
  }
  const hasRole = hasOwn(value, "role");
  if (hasRole && value.role !== undefined && value.role !== "image") return null;

  const expectedKeys = 6 + Number(hasRole);
  if (countOwnKeys(value) === expectedKeys) {
    return value;
  }
  const out: Record<string, unknown> = {
    type: "uploaded_file",
    id: value.id,
    fileName: value.fileName,
    mimeType: value.mimeType,
    size: value.size,
    path: value.path,
  };
  if (hasRole) out.role = value.role;
  return out;
}

function parseAgentAttachment(value: unknown): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  switch (value.type) {
    case "forge_change_request":
      return parseForgeChangeRequestAgentAttachment(value);
    case "forge_issue":
      return parseForgeIssueAgentAttachment(value);
    case "github_pr":
      return parseGitHubPrAgentAttachment(value);
    case "github_issue":
      return parseGitHubIssueAgentAttachment(value);
    case "text":
      return parseTextAgentAttachment(value);
    case "review":
      return parseReviewAgentAttachment(value);
    case "uploaded_file":
      return parseUploadedFileAgentAttachment(value);
    default:
      return null;
  }
}

function parseAgentAttachmentWrapper(
  value: Record<string, unknown>,
): UserComposerAttachment | null {
  if (countOwnKeys(value) !== 2) return null;
  const parsedAttachment = parseAgentAttachment(value.attachment);
  if (parsedAttachment === null) return null;
  if (parsedAttachment === value.attachment) {
    return value as unknown as UserComposerAttachment;
  }
  return {
    kind: "agent_attachment",
    attachment: parsedAttachment,
  } as unknown as UserComposerAttachment;
}

function isStrictUserComposerAttachment(value: Record<string, unknown>): boolean {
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
    default:
      return false;
  }
}

function parseUserComposerAttachment(value: unknown): UserComposerAttachment | null {
  if (!isPlainObject(value)) return null;
  if (value.kind === "plugin_resource") {
    return parsePluginResourceAttachment(value);
  }
  if (value.kind === "agent_attachment") {
    return parseAgentAttachmentWrapper(value);
  }
  return isStrictUserComposerAttachment(value)
    ? (value as unknown as UserComposerAttachment)
    : null;
}

export function isUserComposerAttachment(value: unknown): value is UserComposerAttachment {
  return parseUserComposerAttachment(value) !== null;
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

function parseCanonicalDraftInput(value: unknown): CanonicalDraftInput | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.text !== "string" || !Array.isArray(value.attachments)) {
    return null;
  }
  const hasCwd = hasOwn(value, "cwd");
  let expectedKeys = 2;
  if (hasCwd) {
    if (value.cwd !== undefined && typeof value.cwd !== "string") {
      return null;
    }
    expectedKeys += 1;
  }
  if (countOwnKeys(value) !== expectedKeys) {
    return null;
  }
  const attachments = value.attachments;
  let attachmentsChanged = false;
  let parsedAttachments: UserComposerAttachment[] = attachments as UserComposerAttachment[];
  for (let i = 0; i < attachments.length; i += 1) {
    const parsed = parseUserComposerAttachment(attachments[i]);
    if (parsed === null) {
      return null;
    }
    if (parsed !== attachments[i]) {
      if (!attachmentsChanged) {
        parsedAttachments = (attachments as UserComposerAttachment[]).slice();
        attachmentsChanged = true;
      }
      parsedAttachments[i] = parsed;
    }
  }
  if (!attachmentsChanged) {
    return value as unknown as CanonicalDraftInput;
  }
  return hasCwd
    ? ({
        text: value.text,
        attachments: parsedAttachments,
        cwd: value.cwd,
      } as CanonicalDraftInput)
    : {
        text: value.text,
        attachments: parsedAttachments,
      };
}

export function isCanonicalDraftInput(value: unknown): value is CanonicalDraftInput {
  return parseCanonicalDraftInput(value) !== null;
}

function parseCanonicalDraftRecord(value: unknown): DraftRecord | null {
  if (!isPlainObject(value)) return null;
  if (
    (value.lifecycle !== "active" &&
      value.lifecycle !== "abandoned" &&
      value.lifecycle !== "sent") ||
    !isFiniteNumber(value.updatedAt) ||
    !isPositiveSafeInt(value.version) ||
    countOwnKeys(value) !== 4
  ) {
    return null;
  }
  const parsedInput = parseCanonicalDraftInput(value.input);
  if (parsedInput === null) {
    return null;
  }
  if (parsedInput === value.input) {
    return value as unknown as DraftRecord;
  }
  return {
    input: parsedInput,
    lifecycle: value.lifecycle,
    updatedAt: value.updatedAt,
    version: value.version,
  };
}

export function isCanonicalDraftRecord(value: unknown): value is DraftRecord {
  return parseCanonicalDraftRecord(value) !== null;
}

export function parseDraftStoreState(value: unknown): DraftStoreState | null {
  if (!isPlainObject(value)) return null;
  if (!hasOwn(value, "drafts") || !hasOwn(value, "createModalDraft") || countOwnKeys(value) !== 2) {
    return null;
  }
  if (!isPlainObject(value.drafts)) {
    return null;
  }

  let parsedModal: DraftRecord | null = null;
  if (value.createModalDraft !== null) {
    parsedModal = parseCanonicalDraftRecord(value.createModalDraft);
    if (parsedModal === null) {
      return null;
    }
  }

  const rawDrafts = value.drafts;
  let draftsChanged = false;
  let parsedDrafts: Record<string, DraftRecord> = rawDrafts as Record<string, DraftRecord>;
  for (const key in rawDrafts) {
    if (!hasOwn(rawDrafts, key)) continue;
    const rawRecord = rawDrafts[key];
    const parsedRecord = parseCanonicalDraftRecord(rawRecord);
    if (parsedRecord === null) {
      return null;
    }
    if (parsedRecord !== rawRecord) {
      if (!draftsChanged) {
        parsedDrafts = { ...(rawDrafts as Record<string, DraftRecord>) };
        draftsChanged = true;
      }
      parsedDrafts[key] = parsedRecord;
    }
  }

  if (!draftsChanged && parsedModal === value.createModalDraft) {
    return value as unknown as DraftStoreState;
  }
  return {
    drafts: parsedDrafts,
    createModalDraft: parsedModal,
  };
}

export function parsePersistedDraftEnvelope(rawValue: string | null): DraftStoreState | null {
  if (!rawValue) {
    return null;
  }
  let parsedEnvelope: unknown;
  try {
    parsedEnvelope = JSON.parse(rawValue);
  } catch {
    return null;
  }
  if (
    typeof parsedEnvelope !== "object" ||
    parsedEnvelope === null ||
    !("version" in parsedEnvelope) ||
    parsedEnvelope.version !== DRAFT_STORE_VERSION ||
    !("state" in parsedEnvelope)
  ) {
    return null;
  }
  return parseDraftStoreState(parsedEnvelope.state);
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

export interface StreamItemLike {
  readonly kind: string;
  readonly images?: ReadonlyArray<{ readonly id: string }>;
}

export interface SessionStreamsLike {
  readonly agentStreamTail: ReadonlyMap<string, readonly StreamItemLike[]>;
  readonly agentStreamHead: ReadonlyMap<string, readonly StreamItemLike[]>;
}

const streamItemImageIdsCache = new WeakMap<readonly StreamItemLike[], readonly string[]>();
const streamMapImageIdsCache = new WeakMap<
  ReadonlyMap<string, readonly StreamItemLike[]>,
  readonly string[]
>();
const sessionsImageIdsCache = new WeakMap<Record<string, SessionStreamsLike>, readonly string[]>();

function getStreamItemImageIds(stream: readonly StreamItemLike[]): readonly string[] {
  if (stream.length === 0) {
    return EMPTY_IMAGE_IDS;
  }
  const cached = streamItemImageIdsCache.get(stream);
  if (cached !== undefined) {
    return cached;
  }
  let ids: string[] | undefined;
  for (let i = 0; i < stream.length; i += 1) {
    const item = stream[i];
    if (item.kind !== "user_message" || !item.images || item.images.length === 0) {
      continue;
    }
    for (let j = 0; j < item.images.length; j += 1) {
      if (!ids) ids = [];
      ids.push(item.images[j].id);
    }
  }
  const result = ids ?? EMPTY_IMAGE_IDS;
  streamItemImageIdsCache.set(stream, result);
  return result;
}

function getStreamMapImageIds(
  streams: ReadonlyMap<string, readonly StreamItemLike[]>,
): readonly string[] {
  if (streams.size === 0) {
    return EMPTY_IMAGE_IDS;
  }
  const cached = streamMapImageIdsCache.get(streams);
  if (cached !== undefined) {
    return cached;
  }
  let ids: string[] | undefined;
  for (const stream of streams.values()) {
    const streamIds = getStreamItemImageIds(stream);
    for (let i = 0; i < streamIds.length; i += 1) {
      if (!ids) ids = [];
      ids.push(streamIds[i]);
    }
  }
  const result = ids ?? EMPTY_IMAGE_IDS;
  streamMapImageIdsCache.set(streams, result);
  return result;
}

export function collectSessionsUserImageIds(
  sessions: Record<string, SessionStreamsLike>,
  referencedIds: Set<string>,
): void {
  let cached = sessionsImageIdsCache.get(sessions);
  if (cached === undefined) {
    let ids: string[] | undefined;
    for (const serverId in sessions) {
      if (!hasOwn(sessions, serverId)) continue;
      const session = sessions[serverId];
      const tailIds = getStreamMapImageIds(session.agentStreamTail);
      for (let i = 0; i < tailIds.length; i += 1) {
        if (!ids) ids = [];
        ids.push(tailIds[i]);
      }
      const headIds = getStreamMapImageIds(session.agentStreamHead);
      for (let i = 0; i < headIds.length; i += 1) {
        if (!ids) ids = [];
        ids.push(headIds[i]);
      }
    }
    cached = ids ?? EMPTY_IMAGE_IDS;
    sessionsImageIdsCache.set(sessions, cached);
  }
  for (let i = 0; i < cached.length; i += 1) {
    referencedIds.add(cached[i]);
  }
}
