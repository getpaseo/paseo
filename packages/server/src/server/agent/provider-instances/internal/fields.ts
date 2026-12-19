import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";

/** The fields a form shows for these settings: those whose `visibleWhen` condition holds. */
export function visibleFields(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, JsonValue>>,
): ProviderConfigField[] {
  const values: Record<string, JsonValue | undefined> = {
    ...Object.fromEntries(
      fields.flatMap((field) =>
        "default" in field && field.default !== undefined ? [[field.key, field.default]] : [],
      ),
    ),
    ...settings,
  };
  return fields.filter((field) => {
    if (!field.visibleWhen) return true;
    const expected = field.visibleWhen.equals;
    const actual = values[field.visibleWhen.key];
    return Array.isArray(expected)
      ? expected.some((candidate) => candidate === actual)
      : expected === actual;
  });
}

/** Keep only the secrets of visible secret fields: a hidden field's saved value never reaches hooks. */
export function visibleSecrets(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, JsonValue>>,
  stored: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    visibleFields(fields, settings)
      .filter((field) => field.type === "secret" && stored[field.key] !== undefined)
      .map((field) => [field.key, stored[field.key]]),
  );
}

/** The visible required secret fields that have no value. */
export function missingRequiredSecrets(
  fields: readonly ProviderConfigField[],
  settings: Readonly<Record<string, JsonValue>>,
  secrets: Readonly<Record<string, string>>,
): string[] {
  return visibleFields(fields, settings)
    .filter((field) => field.type === "secret" && field.required && !secrets[field.key])
    .map((field) => field.key);
}
