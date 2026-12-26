import {
  DirectoryFieldValueSchema,
  effectiveProviderSettings,
  visibleProviderConfigFields,
  type DirectoryFieldValue,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import type { SettingValue } from "./instance-settings";

export type SecretDraft = { action: "replace"; value: string } | { action: "clear" };

export type DirectoryDraft =
  | { mode: "default" }
  | { mode: "managed" }
  | { mode: "custom"; text: string };

export type NonSecretDraftValue = string | boolean | DirectoryDraft | undefined;

export interface ProviderSettingsDraft {
  /** User edits to non-secret fields. Absent means follow the host's saved value. */
  values: Record<string, NonSecretDraftValue>;
  /** User edits to secret fields. Absent means leave the host's secret unchanged. */
  secrets: Record<string, SecretDraft>;
}

export interface SettingsSavePlan {
  /** Secret updates to send via `setProviderInstanceSecrets` BEFORE config updates, or null. */
  secretUpdates: Record<string, string | null> | null;
  /** Non-secret updates to send via `patchDaemonConfig`, or null. */
  configUpdates: Record<string, SettingValue | undefined> | null;
  /** Exact draft snapshot captured when saving started, used to clear committed entries safely. */
  submittedSecrets: Record<string, SecretDraft>;
  submittedValues: Record<string, NonSecretDraftValue>;
}

export interface EvaluatedSettingsDraft {
  shownFields: ProviderConfigField[];
  /** Effective values for every field, merging draft edits over saved host values. */
  effectiveValues: Record<string, unknown>;
  /** Raw directory drafts (preserving untrimmed spaces as typed) for every directory field. */
  directoryDrafts: Record<string, DirectoryDraft>;
  dirtyNonSecretKeys: string[];
  dirtySecretKeys: string[];
  invalidKeys: string[];
  isDirty: boolean;
  canSave: boolean;
  savePlan: SettingsSavePlan;
}

export const EMPTY_SETTINGS_DRAFT: ProviderSettingsDraft = { values: {}, secrets: {} };

export function setDraftValue(
  draft: ProviderSettingsDraft,
  key: string,
  value: NonSecretDraftValue,
): ProviderSettingsDraft {
  return {
    ...draft,
    values: { ...draft.values, [key]: value },
  };
}

export function setDraftSecretText(
  draft: ProviderSettingsDraft,
  key: string,
  text: string,
): ProviderSettingsDraft {
  if (text.trim() === "") {
    if (!Object.hasOwn(draft.secrets, key)) return draft;
    const { [key]: _removed, ...rest } = draft.secrets;
    return { ...draft, secrets: rest };
  }
  return {
    ...draft,
    secrets: { ...draft.secrets, [key]: { action: "replace", value: text } },
  };
}

export function markDraftSecretClear(
  draft: ProviderSettingsDraft,
  key: string,
): ProviderSettingsDraft {
  return {
    ...draft,
    secrets: { ...draft.secrets, [key]: { action: "clear" } },
  };
}

export function clearDraftSecretOverride(
  draft: ProviderSettingsDraft,
  key: string,
): ProviderSettingsDraft {
  if (!Object.hasOwn(draft.secrets, key)) return draft;
  const { [key]: _removed, ...rest } = draft.secrets;
  return { ...draft, secrets: rest };
}

function sameDraftValue(a: NonSecretDraftValue, b: NonSecretDraftValue): boolean {
  if (a === b) return true;
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    if (a.mode !== b.mode) return false;
    if (a.mode === "custom" && b.mode === "custom") return a.text === b.text;
    return true;
  }
  return false;
}

function sameSecretDraft(a: SecretDraft | undefined, b: SecretDraft | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.action !== b.action) return false;
  if (a.action === "replace" && b.action === "replace") return a.value === b.value;
  return true;
}

/** Removes only the secret entries that still match what was committed to the host. */
export function clearSecretsFromDraft(
  draft: ProviderSettingsDraft,
  submittedSecrets: Record<string, SecretDraft>,
): ProviderSettingsDraft {
  let changed = false;
  const nextSecrets = { ...draft.secrets };
  for (const [key, submitted] of Object.entries(submittedSecrets)) {
    if (sameSecretDraft(nextSecrets[key], submitted)) {
      delete nextSecrets[key];
      changed = true;
    }
  }
  return changed ? { ...draft, secrets: nextSecrets } : draft;
}

/** Removes only the non-secret entries that still match what was committed to the host. */
export function clearValuesFromDraft(
  draft: ProviderSettingsDraft,
  submittedValues: Record<string, NonSecretDraftValue>,
): ProviderSettingsDraft {
  let changed = false;
  const nextValues = { ...draft.values };
  for (const [key, submitted] of Object.entries(submittedValues)) {
    if (sameDraftValue(nextValues[key], submitted)) {
      delete nextValues[key];
      changed = true;
    }
  }
  return changed ? { ...draft, values: nextValues } : draft;
}

export function savedDirectoryDraft(value: unknown): DirectoryDraft {
  const parsed = DirectoryFieldValueSchema.safeParse(value).data;
  if (!parsed) return { mode: "default" };
  if (parsed.mode === "managed") return { mode: "managed" };
  return { mode: "custom", text: parsed.path };
}

function directoryToSettingValue(draft: DirectoryDraft): DirectoryFieldValue | undefined {
  if (draft.mode === "default") return undefined;
  if (draft.mode === "managed") return { mode: "managed" };
  return { mode: "custom", path: draft.text.trim() };
}

function sameDirectorySetting(
  a: DirectoryFieldValue | undefined,
  b: DirectoryFieldValue | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.mode !== b.mode) return false;
  if (a.mode === "custom" && b.mode === "custom") return a.path === b.path;
  return true;
}

function normalizeNonSecretForSave(
  field: ProviderConfigField,
  value: unknown,
): SettingValue | undefined {
  switch (field.type) {
    case "directory": {
      const parsed = DirectoryFieldValueSchema.safeParse(value).data;
      if (!parsed) return undefined;
      return parsed.mode === "custom" ? { mode: "custom", path: parsed.path.trim() } : parsed;
    }
    case "text": {
      if (typeof value !== "string") return undefined;
      const trimmed = value.trim();
      return trimmed === "" ? undefined : trimmed;
    }
    case "toggle":
      return value === true;
    case "select":
      return typeof value === "string" ? value : undefined;
    case "secret":
      return undefined;
  }
}

const DEFAULT_DIRECTORY_DRAFT: DirectoryDraft = { mode: "default" };

function mergeDraftValues(
  fields: ProviderConfigField[],
  savedValues: Record<string, unknown>,
  savedEffective: Record<string, unknown>,
  draft: ProviderSettingsDraft,
) {
  const directoryDrafts: Record<string, DirectoryDraft> = {};
  const mergedForVisibility: Record<string, unknown> = { ...savedValues };
  const mergedEffective: Record<string, unknown> = { ...savedEffective };

  for (const field of fields) {
    if (field.type === "secret") continue;
    const hasOverride = Object.hasOwn(draft.values, field.key);
    if (field.type === "directory") {
      const dirDraft = hasOverride
        ? (draft.values[field.key] as DirectoryDraft)
        : savedDirectoryDraft(savedValues[field.key]);
      directoryDrafts[field.key] = dirDraft;
      const settingVal = directoryToSettingValue(dirDraft);
      if (settingVal === undefined) {
        delete mergedForVisibility[field.key];
        delete mergedEffective[field.key];
      } else {
        mergedForVisibility[field.key] = settingVal;
        mergedEffective[field.key] = settingVal;
      }
      continue;
    }
    if (!hasOverride) continue;
    const next = draft.values[field.key];
    if (next === undefined) {
      delete mergedForVisibility[field.key];
      mergedEffective[field.key] = field.type === "toggle" ? field.default === true : undefined;
    } else {
      mergedForVisibility[field.key] = next;
      mergedEffective[field.key] = next;
    }
  }
  return { directoryDrafts, mergedForVisibility, mergedEffective };
}

interface CollectedDiff {
  dirtyNonSecretKeys: string[];
  dirtySecretKeys: string[];
  invalidKeys: string[];
  configUpdates: Record<string, SettingValue | undefined>;
  secretUpdates: Record<string, string | null>;
  submittedValues: Record<string, NonSecretDraftValue>;
  submittedSecrets: Record<string, SecretDraft>;
}

function collectSecretDiff(
  field: ProviderConfigField,
  draft: ProviderSettingsDraft,
  secretStatus: Record<string, boolean>,
  diff: CollectedDiff,
): void {
  const secretDraft = draft.secrets[field.key];
  if (!secretDraft) return;
  if (secretDraft.action === "replace") {
    const trimmed = secretDraft.value.trim();
    if (trimmed === "") return;
    diff.dirtySecretKeys.push(field.key);
    diff.secretUpdates[field.key] = trimmed;
    diff.submittedSecrets[field.key] = secretDraft;
    return;
  }
  if (secretStatus[field.key] !== true) return;
  diff.dirtySecretKeys.push(field.key);
  diff.secretUpdates[field.key] = null;
  diff.submittedSecrets[field.key] = secretDraft;
}

function collectDirectoryDiff(
  field: ProviderConfigField,
  draft: ProviderSettingsDraft,
  savedValues: Record<string, unknown>,
  directoryDrafts: Record<string, DirectoryDraft>,
  diff: CollectedDiff,
): void {
  const dirDraft = directoryDrafts[field.key] ?? DEFAULT_DIRECTORY_DRAFT;
  const savedDir = DirectoryFieldValueSchema.safeParse(savedValues[field.key]).data;
  if (dirDraft.mode === "custom" && dirDraft.text.trim() === "") {
    diff.invalidKeys.push(field.key);
    diff.dirtyNonSecretKeys.push(field.key);
    return;
  }
  const nextDir = directoryToSettingValue(dirDraft);
  if (sameDirectorySetting(nextDir, savedDir)) return;
  diff.dirtyNonSecretKeys.push(field.key);
  diff.configUpdates[field.key] = nextDir;
  if (Object.hasOwn(draft.values, field.key)) {
    diff.submittedValues[field.key] = draft.values[field.key];
  }
}

/**
 * Evaluates a provider settings draft against the host's saved values and secret status.
 * Only visible fields contribute to dirty state, validation, and the save plan so hidden fields
 * never keep Save enabled or cause invisible `"Discard changes?"` prompts.
 */
export function evaluateSettingsDraft(input: {
  fields: ProviderConfigField[];
  savedValues: Record<string, unknown>;
  secretStatus: Record<string, boolean>;
  draft: ProviderSettingsDraft;
}): EvaluatedSettingsDraft {
  const { fields, savedValues, secretStatus, draft } = input;
  const savedEffective = effectiveProviderSettings(fields, savedValues);
  const { directoryDrafts, mergedForVisibility, mergedEffective } = mergeDraftValues(
    fields,
    savedValues,
    savedEffective,
    draft,
  );
  const shownFields = visibleProviderConfigFields(fields, mergedForVisibility);
  const diff: CollectedDiff = {
    dirtyNonSecretKeys: [],
    dirtySecretKeys: [],
    invalidKeys: [],
    configUpdates: {},
    secretUpdates: {},
    submittedValues: {},
    submittedSecrets: {},
  };

  for (const field of shownFields) {
    if (field.type === "secret") {
      collectSecretDiff(field, draft, secretStatus, diff);
      continue;
    }
    if (field.type === "directory") {
      collectDirectoryDiff(field, draft, savedValues, directoryDrafts, diff);
      continue;
    }
    if (!Object.hasOwn(draft.values, field.key)) continue;
    const savedNorm = normalizeNonSecretForSave(field, savedEffective[field.key]);
    const nextNorm = normalizeNonSecretForSave(field, mergedEffective[field.key]);
    if (savedNorm === nextNorm) continue;
    diff.dirtyNonSecretKeys.push(field.key);
    diff.configUpdates[field.key] = nextNorm;
    diff.submittedValues[field.key] = draft.values[field.key];
  }

  const isDirty = diff.dirtyNonSecretKeys.length > 0 || diff.dirtySecretKeys.length > 0;
  const canSave = isDirty && diff.invalidKeys.length === 0;

  return {
    shownFields,
    effectiveValues: mergedEffective,
    directoryDrafts,
    dirtyNonSecretKeys: diff.dirtyNonSecretKeys,
    dirtySecretKeys: diff.dirtySecretKeys,
    invalidKeys: diff.invalidKeys,
    isDirty,
    canSave,
    savePlan: {
      secretUpdates: diff.dirtySecretKeys.length > 0 ? diff.secretUpdates : null,
      configUpdates:
        diff.dirtyNonSecretKeys.length > 0 && diff.invalidKeys.length === 0
          ? diff.configUpdates
          : null,
      submittedSecrets: diff.submittedSecrets,
      submittedValues: diff.submittedValues,
    },
  };
}
