import type { AgentProfile, BotLaunchField } from "@getpaseo/client";

export type BotLaunchValues = Readonly<Record<string, string | boolean | undefined>>;

export function initialBotLaunchValues(fields: readonly BotLaunchField[]): BotLaunchValues {
  return Object.fromEntries(
    fields.map((field) => [
      field.id,
      field.type === "toggle" ? field.defaultValue === "true" : (field.defaultValue ?? ""),
    ]),
  );
}

export function missingRequiredLaunchFields(
  fields: readonly BotLaunchField[],
  values: BotLaunchValues,
): BotLaunchField[] {
  return fields.filter((field) => {
    if (!field.required) return false;
    const value = values[field.id];
    return field.type === "toggle" ? value === undefined : !String(value ?? "").trim();
  });
}

function formatLaunchValue(field: BotLaunchField, value: string | boolean | undefined): string {
  if (field.type === "toggle") return value === true ? "Yes" : "No";
  return String(value ?? "").trim();
}

export function formatBotLaunchPrompt(input: {
  draft: string;
  fields: readonly BotLaunchField[];
  values: BotLaunchValues;
}): string {
  const lines = input.fields.flatMap((field) => {
    const value = formatLaunchValue(field, input.values[field.id]);
    return value ? [`${field.label.trim()}: ${value}`] : [];
  });
  const draft = input.draft.trim();
  return [lines.join("\n"), draft].filter(Boolean).join("\n\n");
}

export function botLaunchConfiguration(profile: AgentProfile | null | undefined): {
  fields: readonly BotLaunchField[];
  quickPrompts: NonNullable<AgentProfile["quickPrompts"]>;
} {
  return {
    fields: profile?.launchFields ?? [],
    quickPrompts: profile?.quickPrompts ?? [],
  };
}

export interface BotLaunchInputState {
  profileId: string | null;
  values: BotLaunchValues;
  missingRequired: readonly BotLaunchField[];
}

export interface BotLaunchInputModel {
  getState: () => BotLaunchInputState;
  subscribe: (listener: () => void) => () => void;
  close: () => void;
  setValue: (id: string, value: string | boolean) => void;
  applyProfile: (profile: AgentProfile | null | undefined) => void;
  format: (draft: string) => { text: string; missingRequired: readonly BotLaunchField[] };
}

export function openBotLaunchInputModel(
  profile: AgentProfile | null | undefined,
): BotLaunchInputModel {
  let currentProfile = profile ?? null;
  let values: BotLaunchValues = initialBotLaunchValues(currentProfile?.launchFields ?? []);
  let closed = false;
  const listeners = new Set<() => void>();
  const missingRequired = () =>
    missingRequiredLaunchFields(currentProfile?.launchFields ?? [], values);
  const buildState = (): BotLaunchInputState => ({
    profileId: currentProfile?.id ?? null,
    values,
    missingRequired: missingRequired(),
  });
  let state: BotLaunchInputState = buildState();
  const publish = () => {
    state = buildState();
    if (!closed) for (const listener of listeners) listener();
  };
  return {
    getState: () => state,
    subscribe(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      listeners.clear();
    },
    setValue(id, value) {
      values = { ...values, [id]: value };
      publish();
    },
    applyProfile(nextProfile) {
      const next = nextProfile ?? null;
      if (next?.id === currentProfile?.id && next?.launchFields === currentProfile?.launchFields) {
        return;
      }
      currentProfile = next;
      values = initialBotLaunchValues(next?.launchFields ?? []);
      publish();
    },
    format(draft) {
      const fields = currentProfile?.launchFields ?? [];
      return {
        text: formatBotLaunchPrompt({ draft, fields, values }),
        missingRequired: missingRequired(),
      };
    },
  };
}
