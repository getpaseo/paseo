import {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
  type ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { toErrorMessage } from "@/utils/error-messages";
import type { ProviderSettingsWriter } from "./instance-settings";
import { type TextDraft, openTextDraft, typeText, followHostValue } from "./text-draft";

type Value = DirectoryFieldValue | undefined;
type Mode = "default" | DirectoryFieldValue["mode"];
export interface DirectoryFieldView {
  mode: Mode;
  managedPath?: string;
  draft: TextDraft;
  canSave: boolean;
  saving: boolean;
  error: string | null;
}

interface Field {
  hostValue: Value;
  phase:
    | "synced"
    | "custom-draft"
    | { kind: "saving"; writeId: number; target: Value }
    | { kind: "awaiting-snapshot"; target: Value };
  nextWriteId: number;
  draft: TextDraft;
  error: string | null;
}
function hostPath(value: Value) {
  return value?.mode === "custom" ? value.path : "";
}
function equalDirectoryValue(a: Value, b: Value) {
  return a?.mode === b?.mode && hostPath(a) === hostPath(b);
}
function canSave({ phase, draft, hostValue }: Field) {
  const path = draft.text.trim();
  return typeof phase === "string" && path !== "" && path !== hostPath(hostValue);
}

export function openDirectorySettingsModel(
  initial: ProviderInstanceSettingsSnapshot,
  writer: Pick<ProviderSettingsWriter, "saveValue">,
) {
  let settings = initial;
  const fields = new Map<string, Field>();
  const listeners = new Set<() => void>();
  function read() {
    const previewValues = { ...settings.values };
    const views = new Map<string, DirectoryFieldView>();
    for (const [key, field] of fields) {
      const { phase, hostValue, draft, error } = field;
      let value = hostValue;
      if (phase === "custom-draft") value = { mode: "custom", path: draft.text.trim() };
      else if (typeof phase === "object") value = phase.target;
      if (value) previewValues[key] = value;
      else delete previewValues[key];
      views.set(key, {
        mode: value?.mode ?? "default",
        managedPath: settings.managedDirPath,
        draft,
        error,
        canSave: canSave(field),
        saving: typeof phase === "object" && phase.kind === "saving",
      });
    }
    return { settings, previewValues, fieldView: (key: string) => views.get(key) };
  }
  let state: ReturnType<typeof read>;
  function publish() {
    state = read();
    for (const listener of listeners) listener();
  }
  function applySnapshot(next: ProviderInstanceSettingsSnapshot) {
    if (state && settings === next) return;
    settings = next;
    const removed = new Set(fields.keys());
    for (const { type, key } of next.fields) {
      if (type !== "directory") continue;
      removed.delete(key);
      const hostValue = DirectoryFieldValueSchema.safeParse(next.values[key]).data;
      const field = fields.get(key);
      if (!field) {
        fields.set(key, {
          hostValue,
          phase: "synced",
          draft: openTextDraft(hostPath(hostValue)),
          nextWriteId: 0,
          error: null,
        });
        continue;
      }
      if (equalDirectoryValue(field.hostValue, hostValue)) continue;
      field.hostValue = hostValue;
      field.draft = followHostValue(field.draft, hostPath(hostValue));
      if (typeof field.phase === "object" && field.phase.kind === "awaiting-snapshot")
        field.phase = "synced";
    }
    for (const key of removed) fields.delete(key);
    publish();
  }
  async function write(key: string, field: Field, target: Value) {
    const writeId = ++field.nextWriteId;
    field.phase = { kind: "saving", writeId, target };
    field.error = null;
    publish();
    let error = null;
    try {
      await writer.saveValue(key, target);
    } catch (reason) {
      error = toErrorMessage(reason);
    }
    const { phase } = field;
    if (fields.get(key) !== field || phase.kind !== "saving" || phase.writeId !== writeId) return;
    field.error = error;
    if (error !== null) field.phase = target?.mode === "custom" ? "custom-draft" : "synced";
    else
      field.phase = equalDirectoryValue(field.hostValue, target)
        ? "synced"
        : { kind: "awaiting-snapshot", target };
    publish();
  }
  applySnapshot(initial);
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    applySnapshot,
    chooseMode(key: string, mode: Mode) {
      const field = fields.get(key);
      if (!field) return;
      if (mode !== "custom") return write(key, field, mode === "managed" ? { mode } : undefined);
      field.error = null;
      field.phase = "custom-draft";
      publish();
    },
    typeCustomPath(key: string, text: string) {
      const field = fields.get(key);
      if (!field) return;
      field.draft = typeText(field.draft, text);
      if (field.phase === "synced" && text !== hostPath(field.hostValue))
        field.phase = "custom-draft";
      publish();
    },
    saveCustomPath(key: string) {
      const field = fields.get(key);
      if (!field || !canSave(field)) return;
      return write(key, field, { mode: "custom", path: field.draft.text.trim() });
    },
  };
}
export type DirectorySettingsModel = ReturnType<typeof openDirectorySettingsModel>;
