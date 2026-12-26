import {
  DirectoryFieldValueSchema,
  effectiveProviderSettings,
  visibleProviderConfigFields,
  type DirectoryFieldValue,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";
import equal from "fast-deep-equal";
import { toErrorMessage } from "@/utils/error-messages";
import type {
  ProviderSettingsWriter,
  SecretUpdate,
  SettingValue,
  SettingWrite,
} from "./instance-settings";

/** Plain TypeScript model for the Provider Settings card. See docs/forms.md. */
export type DirectoryMode = "default" | DirectoryFieldValue["mode"];
export interface ProviderSettingsFormHost {
  fields: readonly ProviderConfigField[];
  values: Readonly<Record<string, unknown>>;
  secretStatus: Readonly<Record<string, boolean>>;
  managedDirPath?: string;
}
export type ProviderSettingsFormModel = ReturnType<typeof openProviderSettingsForm>;

type DirDraft = { mode: "default" } | { mode: "managed" } | { mode: "custom"; text: string };
type DraftValue = DirDraft | string | boolean;
type SecretOp = { kind: "replace"; text: string } | { kind: "clear" };

const parseDir = (raw: unknown) => DirectoryFieldValueSchema.safeParse(raw).data;
const customPath = (raw: unknown) => {
  const parsed = parseDir(raw);
  return parsed?.mode === "custom" ? parsed.path : null;
};
function readDirView(raw: unknown, draft: DirDraft | undefined) {
  const parsed = parseDir(raw);
  const hostMode: DirectoryMode | null = parsed?.mode ?? (raw === undefined ? "default" : null);
  return {
    mode: draft ? draft.mode : hostMode,
    path: draft?.mode === "custom" ? draft.text : (customPath(raw) ?? ""),
  };
}

function toSettingValue(f: ProviderConfigField, d: DraftValue): SettingValue | undefined {
  if (f.type === "directory") {
    const dir = d as DirDraft;
    if (dir.mode === "default") return undefined;
    return dir.mode === "managed" ? { mode: "managed" } : { mode: "custom", path: dir.text.trim() };
  }
  return f.type === "text" ? (d as string).trim() || undefined : (d as SettingValue);
}

const needsNormalize = (f: ProviderConfigField | undefined, prev: DraftValue, next: unknown) =>
  f?.type === "directory"
    ? (prev as DirDraft).mode === "custom" && (prev as { text: string }).text !== customPath(next)
    : f?.type === "text" && prev !== (next ?? "");

export function openProviderSettingsForm(initial: ProviderSettingsFormHost) {
  const listeners = new Set<() => void>();
  const copy = (h: ProviderSettingsFormHost) => ({
    ...h,
    values: { ...h.values },
    secretStatus: { ...h.secretStatus },
  });
  let host: ProviderSettingsFormHost = copy(initial);
  const drafts: Record<string, DraftValue> = Object.create(null);
  const secrets: Record<string, SecretOp> = Object.create(null);
  const revisions: Record<string, number> = Object.create(null);
  let saving = false;
  let error: string | null = null;
  let closed = false;
  const bump = (k: string) => void (revisions[k] = (revisions[k] ?? 0) + 1);
  const find = (k: string) => host.fields.find((f) => f.key === k);

  function buildMerged() {
    const merged: Record<string, unknown> = { ...host.values };
    for (const f of host.fields) {
      if (!Object.hasOwn(drafts, f.key) || f.type === "secret") continue;
      const next = toSettingValue(f, drafts[f.key]);
      if (next === undefined) delete merged[f.key];
      else merged[f.key] = next;
    }
    return merged;
  }

  function matchesHost(
    f: ProviderConfigField,
    d: DraftValue,
    eff: Readonly<Record<string, unknown>>,
    exact = false,
  ): boolean {
    if (f.type === "select") return d === eff[f.key];
    if (f.type === "toggle") return d === (eff[f.key] === true);
    if (f.type === "secret") return false;
    if (f.type === "text" && exact) {
      return d === (typeof host.values[f.key] === "string" ? host.values[f.key] : "");
    }
    if (f.type === "directory" && (d as DirDraft).mode === "custom") {
      const existing = customPath(host.values[f.key]);
      const text = (d as { mode: "custom"; text: string }).text;
      return existing !== null && (exact ? text === existing : text.trim() === existing);
    }
    return equal(toSettingValue(f, d), host.values[f.key]);
  }

  function pruneHidden(): void {
    for (let i = 0; i < Math.max(1, host.fields.length); i++) {
      const shown = new Set(
        visibleProviderConfigFields(host.fields, buildMerged()).map((f) => f.key),
      );
      let removed = false;
      for (const map of [drafts, secrets]) {
        for (const k of Object.keys(map)) {
          if (shown.has(k)) continue;
          delete map[k];
          bump(k);
          removed = true;
        }
      }
      if (!removed) break;
    }
  }

  function collect(visible: readonly ProviderConfigField[]) {
    const effHost = effectiveProviderSettings(host.fields, host.values);
    const configUpdates: SettingWrite[] = [];
    const secretUpdates: SecretUpdate[] = [];
    let invalidCustom = false;
    let stagedCustom = false;
    for (const f of visible) {
      if (f.type === "secret") {
        const op = secrets[f.key];
        if (op?.kind === "clear" && host.secretStatus[f.key] === true) {
          secretUpdates.push({ key: f.key, value: null });
        } else if (op?.kind === "replace" && op.text.trim()) {
          secretUpdates.push({ key: f.key, value: op.text.trim() });
        }
      } else if (Object.hasOwn(drafts, f.key)) {
        const d = drafts[f.key];
        if (f.type === "directory" && (d as DirDraft).mode === "custom") {
          stagedCustom = true;
          if (!(d as { text: string }).text.trim()) {
            invalidCustom = true;
            continue;
          }
        }
        if (!matchesHost(f, d, effHost)) {
          configUpdates.push({ key: f.key, value: toSettingValue(f, d) });
        }
      }
    }
    return { configUpdates, secretUpdates, invalidCustom, stagedCustom };
  }

  function derive() {
    const merged = buildMerged();
    const effective = effectiveProviderSettings(host.fields, merged);
    const visibleFields = visibleProviderConfigFields(host.fields, merged);
    const { configUpdates, secretUpdates, invalidCustom, stagedCustom } = collect(visibleFields);
    const directoryModes: Record<string, DirectoryMode | null> = {};
    const textValues: Record<string, string> = {};
    const pendingSecretClears: Record<string, boolean> = {};
    for (const f of visibleFields) {
      const k = f.key;
      if (f.type === "directory") {
        const view = readDirView(
          host.values[k],
          Object.hasOwn(drafts, k) ? (drafts[k] as DirDraft) : undefined,
        );
        directoryModes[k] = view.mode;
        textValues[k] = view.path;
      } else if (f.type === "text") {
        const saved = typeof effective[k] === "string" ? (effective[k] as string) : "";
        textValues[k] = Object.hasOwn(drafts, k) ? (drafts[k] as string) : saved;
      } else if (f.type === "secret") {
        const op = secrets[k];
        textValues[k] = op?.kind === "replace" ? op.text : "";
        pendingSecretClears[k] = host.secretStatus[k] === true && op?.kind === "clear";
      }
    }
    const hasChanges = configUpdates.length > 0 || secretUpdates.length > 0;
    return {
      visibleFields,
      effective,
      directoryModes,
      textValues,
      revisions: { ...revisions },
      secretStatus: host.secretStatus,
      pendingSecretClears,
      isDirty: saving || hasChanges || (stagedCustom && invalidCustom),
      canSave: !saving && hasChanges && !invalidCustom,
      isSaving: saving,
      error,
    };
  }

  let state = derive();
  const publish = () => {
    if (closed) return;
    state = derive();
    for (const fn of listeners) fn();
  };
  const stage = (k: string, field: ProviderConfigField, draft: DraftValue) => {
    const effHost = effectiveProviderSettings(host.fields, host.values);
    if (matchesHost(field, draft, effHost, true)) delete drafts[k];
    else drafts[k] = draft;
    error = null;
    pruneHidden();
    publish();
  };
  const editSecret = (k: string, apply: () => void) => {
    if (saving || find(k)?.type !== "secret") return;
    error = null;
    apply();
    publish();
  };

  return {
    getState: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    applyHost(next: ProviderSettingsFormHost) {
      if (
        next.fields === host.fields &&
        next.managedDirPath === host.managedDirPath &&
        equal(next.values, host.values) &&
        equal(next.secretStatus, host.secretStatus)
      ) {
        return;
      }
      const prevVals = host.values;
      host = copy(next);
      const eff = effectiveProviderSettings(host.fields, host.values);
      for (const f of host.fields) {
        const k = f.key;
        if (f.type === "secret") {
          if (!saving && secrets[k]?.kind === "clear" && host.secretStatus[k] !== true) {
            delete secrets[k];
          }
        } else if (!Object.hasOwn(drafts, k)) {
          if (!equal(prevVals[k], host.values[k])) bump(k);
        } else if (!saving && matchesHost(f, drafts[k], eff)) {
          const prev = drafts[k];
          delete drafts[k];
          if (needsNormalize(f, prev, host.values[k])) bump(k);
        }
      }
      if (!saving) pruneHidden();
      publish();
    },
    setDirectoryMode(k: string, mode: DirectoryMode) {
      const f = find(k);
      if (saving || f?.type !== "directory") return;
      if (mode === "custom") bump(k);
      stage(k, f, mode === "custom" ? { mode, text: customPath(host.values[k]) ?? "" } : { mode });
    },
    setDirectoryPath(k: string, text: string) {
      const f = find(k);
      if (!saving && f?.type === "directory") stage(k, f, { mode: "custom", text });
    },
    setValue(k: string, value: string | boolean) {
      const f = find(k);
      if (!saving && f && f.type !== "directory" && f.type !== "secret") stage(k, f, value);
    },
    setSecretText: (k: string, text: string) =>
      editSecret(k, () => {
        if (text) secrets[k] = { kind: "replace", text };
        else delete secrets[k];
      }),
    clearSecret: (k: string) =>
      editSecret(k, () => {
        if (host.secretStatus[k] !== true) return;
        secrets[k] = { kind: "clear" };
        bump(k);
      }),
    undoClearSecret: (k: string) =>
      editSecret(k, () => void (secrets[k]?.kind === "clear" && delete secrets[k])),
    async save(writer: ProviderSettingsWriter): Promise<boolean> {
      if (!state.canSave) return false;
      const { configUpdates, secretUpdates } = collect(state.visibleFields);
      if (!secretUpdates.length && !configUpdates.length) return false;
      saving = true;
      error = null;
      publish();
      try {
        if (secretUpdates.length) {
          await writer.saveSecrets(secretUpdates);
          const nextSecrets = { ...host.secretStatus };
          for (const { key, value } of secretUpdates) {
            delete secrets[key];
            nextSecrets[key] = value !== null;
            bump(key);
          }
          host = { ...host, secretStatus: nextSecrets };
        }
        if (configUpdates.length) {
          await writer.saveValues(configUpdates);
          const nextValues = { ...host.values };
          for (const { key, value } of configUpdates) {
            const prev = drafts[key];
            delete drafts[key];
            if (value === undefined) delete nextValues[key];
            else nextValues[key] = value;
            if (prev !== undefined && needsNormalize(find(key), prev, nextValues[key])) bump(key);
          }
          host = { ...host, values: nextValues };
        }
        saving = false;
        pruneHidden();
        publish();
        return true;
      } catch (failure) {
        saving = false;
        error = toErrorMessage(failure);
        publish();
        return false;
      }
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}
