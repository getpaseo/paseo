import {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
} from "@getpaseo/protocol/provider-config";
import { toErrorMessage } from "@/utils/error-messages";
import type { ProviderSettingsWriter } from "./instance-settings";
import { followHostValue, openTextDraft, typeText, type TextDraft } from "./text-draft";

// What the user has changed on a directory row that the host has not accepted yet. The host's own
// value is an argument to these functions, never part of the edit, so there is no copy to sync.

export type DirectoryMode = "default" | "managed" | "custom";
/** `undefined` is Default: the field is unset. */
type Target = DirectoryFieldValue | undefined;

/** A write counts only on the connection it was sent on. */
interface Write {
  writer: ProviderSettingsWriter;
  target: Target;
}
interface Failure {
  writer: ProviderSettingsWriter;
  message: string;
}

export type DirectoryEdit =
  | { kind: "idle"; failure?: Failure }
  | { kind: "saving-mode"; write: Write }
  | {
      kind: "custom-draft";
      draft: TextDraft;
      save?: Write;
      failure?: Failure;
      /** Custom was picked before a mode write was answered, so the host's mode may still change. */
      overtookMode?: boolean;
    };

export const NO_DIRECTORY_EDIT: DirectoryEdit = { kind: "idle" };

export interface DirectoryHost {
  /** The field's value in the host's accepted config. */
  value: unknown;
  writer: ProviderSettingsWriter;
}

function readHost(value: unknown) {
  const saved = DirectoryFieldValueSchema.safeParse(value).data;
  return { saved, path: saved?.mode === "custom" ? saved.path : "" };
}

/** What the row shows: the user's edit where there is one, otherwise what the host holds. */
export function readDirectory(edit: DirectoryEdit, { value, writer }: DirectoryHost) {
  const { saved, path } = readHost(value);
  if (edit.kind === "saving-mode") {
    const shown = edit.write.writer === writer ? edit.write.target : saved;
    return { shown, draft: openTextDraft(path), saving: false, error: undefined };
  }
  const error = edit.failure?.writer === writer ? edit.failure.message : undefined;
  if (edit.kind === "idle") {
    return { shown: saved, draft: openTextDraft(path), saving: false, error };
  }
  const draft = followHostValue(edit.draft, path);
  const shown: Target = { mode: "custom", path: draft.text.trim() };
  return { shown, draft, saving: edit.save?.writer === writer, error };
}

/** Picking Custom writes nothing. It starts from the host's path, without the last mode's error. */
function openCustom(edit: DirectoryEdit, host: DirectoryHost): DirectoryEdit {
  const { path } = readHost(host.value);
  const overtookMode = edit.kind === "saving-mode";
  // The overtaken write is about to drop this path from the host, so the draft has to keep it.
  const edited = overtookMode && path !== "";
  return { kind: "custom-draft", draft: { ...openTextDraft(path), edited }, overtookMode };
}

function typePath(edit: DirectoryEdit, text: string, host: DirectoryHost): DirectoryEdit {
  const { draft } = readDirectory(edit, host);
  if (edit.kind !== "custom-draft") {
    const failure = edit.kind === "idle" ? edit.failure : undefined;
    return closeUnedited({ kind: "custom-draft", draft: typeText(draft, text), failure });
  }
  return closeUnedited({ ...edit, draft: typeText(draft, text, hasWriteOut(edit)) });
}

function settleWrite(edit: DirectoryEdit, write: Write, failure?: Failure): DirectoryEdit {
  if (edit.kind === "saving-mode" && edit.write === write) return { kind: "idle", failure };
  if (edit.kind !== "custom-draft" || edit.save !== write) return edit;
  if (failure) {
    const draft = typeText(edit.draft, edit.draft.text, edit.overtookMode);
    return closeUnedited({ ...edit, draft, save: undefined, failure });
  }
  const saved = write.target?.mode === "custom" && write.target.path === edit.draft.text.trim();
  return saved ? NO_DIRECTORY_EDIT : { kind: "custom-draft", draft: edit.draft };
}

/** A draft back at the host's own path is no edit, so the row follows the host again. */
function closeUnedited(edit: Extract<DirectoryEdit, { kind: "custom-draft" }>): DirectoryEdit {
  if (edit.draft.edited || edit.draft.hostValue === "") return edit;
  return { kind: "idle", failure: edit.failure };
}

function hasWriteOut(edit: DirectoryEdit): boolean {
  if (edit.kind === "custom-draft") return Boolean(edit.save || edit.overtookMode);
  return edit.kind === "saving-mode";
}

/** The row's commands. `update` applies a change to the latest edit, which can outlive the row. */
export function directoryCommands(input: {
  fieldKey: string;
  edit: DirectoryEdit;
  host: DirectoryHost;
  update: (change: (current: DirectoryEdit) => DirectoryEdit) => void;
}) {
  const { fieldKey, edit, host, update } = input;
  const { writer } = host;
  function send(write: Write, next: DirectoryEdit) {
    update(() => next);
    void writer.saveValue(fieldKey, write.target).then(
      () => update((current) => settleWrite(current, write)),
      (error: unknown) => {
        const failure = { writer, message: toErrorMessage(error) };
        update((current) => settleWrite(current, write, failure));
      },
    );
  }
  return {
    pick(mode: DirectoryMode) {
      if (mode === "custom") {
        update((current) => openCustom(current, host));
        return;
      }
      const savedMode = readHost(host.value).saved?.mode ?? "default";
      if (savedMode === mode && !hasWriteOut(edit)) {
        update(() => NO_DIRECTORY_EDIT);
        return;
      }
      const write: Write = { writer, target: mode === "managed" ? { mode } : undefined };
      send(write, { kind: "saving-mode", write });
    },
    type: (text: string) => update((current) => typePath(current, text, host)),
    savePath(path: string) {
      const save: Write = { writer, target: { mode: "custom", path } };
      const { draft } = readDirectory(edit, host);
      const overtookMode = edit.kind === "custom-draft" && edit.overtookMode;
      send(save, { kind: "custom-draft", draft, save, overtookMode });
    },
  };
}
