// The settings a base provider declares for its instances: which fields apply and where an edit goes.
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";

export type SettingValue = string | boolean;

const KNOWN_TYPES: ReadonlySet<string> = new Set(["select", "toggle", "text", "secret"]);

/** The value a field stands at: what is stored, else its declared default. */
export function readSettingValue(
  field: ProviderConfigField,
  values: Record<string, unknown>,
): unknown {
  const stored = values[field.key];
  if (stored !== undefined) return stored;
  if (field.type === "toggle") return field.default ?? false;
  if (field.type === "select") return field.default;
  return undefined;
}

/** The fields to draw, in declared order. A newer host may declare types this app cannot draw. */
export function shownFields(
  fields: readonly ProviderConfigField[],
  values: Record<string, unknown>,
): ProviderConfigField[] {
  const current = new Map(fields.map((field) => [field.key, readSettingValue(field, values)]));
  return fields.filter((field) => {
    if (!KNOWN_TYPES.has(field.type)) return false;
    const condition = field.visibleWhen;
    if (!condition) return true;
    const value = current.get(condition.key);
    return Array.isArray(condition.equals)
      ? condition.equals.includes(value as never)
      : condition.equals === value;
  });
}

/** A provider's `instanceSettings` as config.json holds them. */
export type StoredSettings = NonNullable<
  NonNullable<MutableDaemonConfigPatch["providers"]>[string]["instanceSettings"]
>;

export interface ProviderSettingsWriter {
  /** `undefined` unsets the field, so its default applies again. */
  saveValue: (key: string, value: SettingValue | undefined) => Promise<void>;
  /** `null` clears the secret. Secrets go to the host's secret store, never to config.json. */
  saveSecret: (key: string, value: string | null) => Promise<void>;
}

export interface ProviderSettingsWriterDeps {
  providerId: string;
  /** The provider's `instanceSettings` as config holds them now. */
  readStored: () => StoredSettings | undefined;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<unknown>;
  setSecrets: (
    providerId: string,
    secrets: Record<string, string | null>,
  ) => Promise<{ error: string | null }>;
}

export function createProviderSettingsWriter({
  providerId,
  readStored,
  patchConfig,
  setSecrets,
}: ProviderSettingsWriterDeps): ProviderSettingsWriter {
  // The host replaces `instanceSettings` whole, so a write sends every stored value. Writes run one
  // at a time so that each reads what the one before it stored.
  let pending: Promise<unknown> = Promise.resolve();
  return {
    saveValue(key, value) {
      const write = pending.then(async () => {
        const { [key]: _previous, ...others } = readStored() ?? {};
        const instanceSettings = value === undefined ? others : { ...others, [key]: value };
        await patchConfig({ providers: { [providerId]: { instanceSettings } } });
        return undefined;
      });
      pending = write.catch(() => undefined);
      return write;
    },
    async saveSecret(key, value) {
      const { error } = await setSecrets(providerId, { [key]: value });
      if (error) throw new Error(error);
    },
  };
}
