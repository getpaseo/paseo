import { z } from "zod";
import type { AgentProvider, JsonValue } from "./agent-types.js";
import { AgentProviderSchema } from "./provider-manifest.js";

// WebSocket payloads and config files have already crossed JSON serialization. Keeping this as
// unknown avoids zod-aot's recursive z.json() object-codegen regression.
export const JsonWireValueSchema = z.unknown() as z.ZodType<JsonValue>;

const ProviderCommandDefaultSchema = z.object({
  mode: z.literal("default"),
});

const ProviderCommandAppendSchema = z.object({
  mode: z.literal("append"),
  args: z.array(z.string()).optional(),
});

const ProviderCommandReplaceSchema = z.object({
  mode: z.literal("replace"),
  argv: z.array(z.string().min(1)).min(1),
});

export const ProviderCommandSchema = z.discriminatedUnion("mode", [
  ProviderCommandDefaultSchema,
  ProviderCommandAppendSchema,
  ProviderCommandReplaceSchema,
]);

export const ProviderRuntimeSettingsSchema = z.object({
  command: ProviderCommandSchema.optional(),
  env: z.record(z.string(), z.string()).optional(),
  /** Removed from the inherited environment before `env` applies, so `env` can set them again. */
  unsetEnv: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
});

export const ProviderPaseoToolsPolicySchema = z.object({
  enabled: z.boolean().optional(),
  disabledTools: z.array(z.string()).optional(),
});

const ProviderProfileThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});

export const ProviderProfileModelSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.array(ProviderProfileThinkingOptionSchema).optional(),
});

export const DirectoryFieldValueSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("managed") }),
  z.object({ mode: z.literal("custom"), path: z.string().trim().min(1) }),
]);
export type DirectoryFieldValue = Readonly<z.infer<typeof DirectoryFieldValueSchema>>;

/** A field is shown only while the instance setting at `key` equals `equals` (any member of an array). */
const ProviderConfigFieldVisibilitySchema = z.object({
  key: z.string(),
  equals: JsonWireValueSchema as z.ZodType<JsonValue | readonly JsonValue[]>,
});

const ProviderConfigFieldBase = {
  key: z.string().min(1),
  label: z.string(),
  description: z.string().optional(),
  visibleWhen: ProviderConfigFieldVisibilitySchema.optional(),
};

/**
 * One setting a provider instance exposes. Readers skip a `type` they do not know
 * (`safeParseSkippingUnknownVariants`), so new field types are additive.
 */
export const ProviderConfigFieldSchema = z.discriminatedUnion("type", [
  z.object({
    ...ProviderConfigFieldBase,
    type: z.literal("directory"),
    defaultLabel: z.string().optional(),
    required: z.boolean().optional(),
  }),
  z.object({
    ...ProviderConfigFieldBase,
    type: z.enum(["text", "secret"]),
    placeholder: z.string().optional(),
    required: z.boolean().optional(),
  }),
  z.object({
    ...ProviderConfigFieldBase,
    type: z.literal("toggle"),
    default: z.boolean().optional(),
  }),
  z.object({
    ...ProviderConfigFieldBase,
    type: z.literal("select"),
    default: z.string().optional(),
    options: z.array(
      z.object({ value: z.string(), label: z.string(), description: z.string().optional() }),
    ),
  }),
]);

/** Saved values safe to show in provider settings. Defaults are applied separately. */
export function publicProviderSettings<T>(
  fields: readonly z.infer<typeof ProviderConfigFieldSchema>[],
  stored: Readonly<Record<string, T>>,
): Record<string, T> {
  const keys = new Set(fields.map((field) => field.key));
  for (const field of fields) {
    if (field.type === "secret") keys.delete(field.key);
  }
  return Object.fromEntries(
    Object.entries(stored).filter(([key, value]) => keys.has(key) && value !== undefined),
  );
}

/**
 * What each setting stands at: the stored value, else the field's declared default, else absent.
 * Without a prototype, so a key named like an Object property reads as absent.
 */
export function effectiveProviderSettings(
  fields: readonly z.infer<typeof ProviderConfigFieldSchema>[],
  settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return Object.assign(
    Object.create(null) as Record<string, unknown>,
    Object.fromEntries(
      fields.flatMap((field) =>
        "default" in field && field.default !== undefined ? [[field.key, field.default]] : [],
      ),
    ),
    settings,
  );
}

function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(
      ([key, value]) => Object.hasOwn(b, key) && equalJson(value, Reflect.get(b, key)),
    )
  );
}

/**
 * The fields a form shows for these settings: those whose `visibleWhen` condition holds against the
 * effective values. The daemon and the app both decide it here.
 */
export function visibleProviderConfigFields(
  fields: readonly z.infer<typeof ProviderConfigFieldSchema>[],
  settings: Readonly<Record<string, unknown>>,
): z.infer<typeof ProviderConfigFieldSchema>[] {
  const values = effectiveProviderSettings(fields, settings);
  return fields.filter((field) => {
    if (!field.visibleWhen) return true;
    const expected = field.visibleWhen.equals;
    const actual = values[field.visibleWhen.key];
    return Array.isArray(expected)
      ? expected.some((candidate) => equalJson(candidate, actual))
      : equalJson(expected, actual);
  });
}

/**
 * The visible required secret fields with nothing stored. An instance cannot run while there is one.
 */
export function missingRequiredSecretFields(
  fields: readonly z.infer<typeof ProviderConfigFieldSchema>[],
  settings: Readonly<Record<string, unknown>>,
  isStored: (key: string) => boolean,
): z.infer<typeof ProviderConfigFieldSchema>[] {
  return visibleProviderConfigFields(fields, settings).filter(
    (field) => field.type === "secret" && field.required && !isStored(field.key),
  );
}

/** What a client needs to render an instance's settings form. Carries no secret value. */
export const ProviderInstanceSettingsSnapshotSchema = z.object({
  fields: z.array(ProviderConfigFieldSchema),
  managedDirPath: z.string().optional(),
  /** Current non-secret values, keyed by field. */
  values: z.record(z.string(), JsonWireValueSchema),
  /** Whether each `secret` field has a stored value. */
  secretStatus: z.record(z.string(), z.boolean()),
});

export const ProviderOverrideSchema = z.object({
  extends: z.string().optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  command: z.array(z.string().min(1)).min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  params: z.record(z.string(), z.unknown()).optional(),
  models: z.array(ProviderProfileModelSchema).optional(),
  additionalModels: z.array(ProviderProfileModelSchema).optional(),
  shownModels: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  paseoTools: ProviderPaseoToolsPolicySchema.optional(),
  enabled: z.boolean().optional(),
  order: z.number().optional(),
  /** Give this instance its own directory under the daemon home. */
  instanceDir: z.literal(true).optional(),
  /** Non-secret values for the fields the base provider declares. Secrets never live here. */
  instanceSettings: z.record(z.string(), JsonWireValueSchema).optional(),
});

const BUILTIN_PROVIDER_IDS = ["claude", "codex", "copilot", "opencode", "pi", "omp"] as const;
export const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const ProviderOverridesSchema = z
  .record(z.string(), ProviderOverrideSchema)
  .superRefine((providers, ctx) => {
    const builtinProviderIdSet = new Set<string>(BUILTIN_PROVIDER_IDS);

    for (const [providerId, provider] of Object.entries(providers)) {
      if (!PROVIDER_ID_PATTERN.test(providerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Provider ID "${providerId}" must match ${PROVIDER_ID_PATTERN}.`,
        });
      }

      const isBuiltinProvider = builtinProviderIdSet.has(providerId);
      // Config loads before plugin registration. An entry without extends is an override,
      // and an extending entry's base provider is validated once the registry is built.
      // Configurable plugin IDs use this existing config alphabet; dots/underscores remain
      // registration-only.
      if (!isBuiltinProvider && provider.extends && !provider.label?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "label"],
          message: `Custom provider "${providerId}" must declare label.`,
        });
      }

      if (provider.extends === "acp" && !provider.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId, "command"],
          message: `Provider "${providerId}" extending "acp" must declare command.`,
        });
      }
    }
  });

export const AgentProviderRuntimeSettingsMapSchema = z
  .record(z.string(), ProviderRuntimeSettingsSchema)
  .superRefine((providers, ctx) => {
    for (const providerId of Object.keys(providers)) {
      const parsedProviderId = AgentProviderSchema.safeParse(providerId);
      if (!parsedProviderId.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [providerId],
          message: `Invalid agent provider "${providerId}".`,
        });
      }
    }
  });

export type ProviderCommand = z.infer<typeof ProviderCommandSchema>;
export type ProviderRuntimeSettings = z.infer<typeof ProviderRuntimeSettingsSchema>;
export type ProviderPaseoToolsPolicy = z.infer<typeof ProviderPaseoToolsPolicySchema>;
export type ProviderProfileModel = z.infer<typeof ProviderProfileModelSchema>;
export type ProviderConfigField = z.infer<typeof ProviderConfigFieldSchema>;
export type ProviderInstanceSettingsSnapshot = z.infer<
  typeof ProviderInstanceSettingsSnapshotSchema
>;
export type ProviderOverride = z.infer<typeof ProviderOverrideSchema>;
export type ProviderOverrides = z.infer<typeof ProviderOverridesSchema>;
export type AgentProviderRuntimeSettingsMap = Partial<
  Record<AgentProvider, ProviderRuntimeSettings>
>;
