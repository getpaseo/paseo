import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  missingRequiredSecretFields,
  visibleProviderConfigFields,
  type ProviderConfigField,
} from "@getpaseo/protocol/provider-config";

/** A stored secret is an own, non-empty string: a key named like an Object property is not one. */
export function storedSecret(
  stored: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(stored, key)) return undefined;
  const value = stored[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Keep only the secrets of visible secret fields: a hidden field's saved value never reaches hooks. */
export function visibleSecrets(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, JsonValue>>,
  stored: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    visibleProviderConfigFields(fields, settings)
      .filter((field) => field.type === "secret" && storedSecret(stored, field.key) !== undefined)
      .map((field) => [field.key, stored[field.key]]),
  );
}

/** The labels of the visible required secret fields that have no value. */
export function missingRequiredSecrets(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, JsonValue>>,
  secrets: Readonly<Record<string, string>>,
): string[] {
  return missingRequiredSecretFields(
    fields,
    settings,
    (key) => storedSecret(secrets, key) !== undefined,
  ).map((field) => field.label);
}

/** What the user reads when a launch is refused. Every surface shows this text as it is. */
export function missingSecretsMessage(
  providerLabel: string,
  fieldLabels: readonly string[],
): string {
  const missing = new Intl.ListFormat("en").format(fieldLabels);
  const pronoun = fieldLabels.length === 1 ? "it" : "them";
  return `${providerLabel} is missing its ${missing}. Add ${pronoun} in the provider's settings.`;
}

/** What hooks see for an instance: the settings the schema accepts and the secrets of visible fields. */
export type InstanceContextResult =
  | { settings: Record<string, JsonValue>; secrets: Record<string, string> }
  | { invalid: string; cause: unknown };

/**
 * Apply the settings schema, then show hooks only the secrets of fields visible under the parsed
 * settings. Daemon-side and worker-side hooks both build their context here, so the same plugin
 * sees the same keys wherever it runs.
 */
export function buildInstanceContext(input: {
  instanceSettings: ProviderInstanceHooks["instanceSettings"];
  settings: Record<string, JsonValue>;
  stored: Readonly<Record<string, string>>;
}): InstanceContextResult {
  const { instanceSettings, settings, stored } = input;
  const parsed = instanceSettings
    ? instanceSettings.schema.safeParse(settings)
    : { success: true as const, data: settings };
  if (!parsed.success) return { invalid: parsed.error.message, cause: parsed.error };
  return {
    settings: parsed.data,
    secrets: visibleSecrets(instanceSettings?.fields ?? [], parsed.data, stored),
  };
}
