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
    | { kind: "synced" }
    | { kind: "custom-draft" }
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
  return (
    (phase.kind === "synced" || phase.kind === "custom-draft") &&
    path !== "" &&
    path !== hostPath(hostValue)
  );
}

export function openDirectorySettingsModel(
  initial: ProviderInstanceSettingsSnapshot,
  writer: Pick<ProviderSettingsWriter, "saveValue">,
) {
  let managedPath = initial.managedDirPath;
  const fields = new Map<string, Field>();
  const listeners = new Set<() => void>();
  function read() {
    const overrides = new Map<string, Value>();
    const views = new Map<string, DirectoryFieldView>();
    for (const [key, field] of fields) {
      const { phase, hostValue, draft, error } = field;
      let value = hostValue;
      if (phase.kind === "custom-draft") value = { mode: "custom", path: draft.text.trim() };
      else if (phase.kind !== "synced") value = phase.target;
      if (phase.kind !== "synced") overrides.set(key, value);
      views.set(key, {
        mode: value?.mode ?? "default",
        managedPath,
        draft,
        error,
        canSave: canSave(field),
        saving: phase.kind === "saving",
      });
    }
    function previewValues(values: ProviderInstanceSettingsSnapshot["values"]) {
      if (!overrides.size) return values;
      const preview = { ...values };
      for (const [key, value] of overrides) {
        if (value) preview[key] = value;
        else delete preview[key];
      }
      return preview;
    }
    return { previewValues, fieldView: (key: string) => views.get(key) };
  }
  let state = read();
  function publish() {
    state = read();
    for (const listener of listeners) listener();
  }
  function applySnapshot(next: ProviderInstanceSettingsSnapshot) {
    let changed = fields.size > 0 && managedPath !== next.managedDirPath;
    managedPath = next.managedDirPath;
    const removed = new Set(fields.keys());
    for (const { type, key } of next.fields) {
      if (type !== "directory") continue;
      removed.delete(key);
      const hostValue = DirectoryFieldValueSchema.safeParse(next.values[key]).data;
      const field = fields.get(key);
      if (!field) {
        changed = true;
        fields.set(key, {
          hostValue,
          phase: { kind: "synced" },
          draft: openTextDraft(hostPath(hostValue)),
          nextWriteId: 0,
          error: null,
        });
        continue;
      }
      if (equalDirectoryValue(field.hostValue, hostValue)) continue;
      changed = true;
      field.hostValue = hostValue;
      const path = hostPath(hostValue);
      field.draft =
        field.phase.kind === "custom-draft"
          ? { ...field.draft, hostValue: path }
          : followHostValue(field.draft, path);
      if (field.phase.kind === "awaiting-snapshot") field.phase = { kind: "synced" };
    }
    for (const key of removed) fields.delete(key);
    if (changed || removed.size) publish();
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
    if (error !== null)
      field.phase = target?.mode === "custom" ? { kind: "custom-draft" } : { kind: "synced" };
    else
      field.phase = equalDirectoryValue(field.hostValue, target)
        ? { kind: "synced" }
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
      field.phase = { kind: "custom-draft" };
      publish();
    },
    typeCustomPath(key: string, text: string) {
      const field = fields.get(key);
      if (!field) return;
      field.draft = typeText(field.draft, text);
      field.phase = { kind: "custom-draft" };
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
