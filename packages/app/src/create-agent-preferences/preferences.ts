import { z } from "zod";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";

const optionsSchema = z.record(z.string(), z.json());

export interface ProviderPreferences {
  model?: string;
  mode?: string;
  thinkingByModel?: Record<string, string>;
  /** Last-used values of the provider's option controls, by option key. */
  options?: Record<string, unknown>;
}

export type LaunchTarget = { kind: "chat" } | { kind: "terminal"; profileId: string };

export interface FormPreferenceScope {
  serverId: string;
  projectId: string;
}

export interface ProjectFormPreferences {
  provider?: string;
  providerPreferences?: Record<string, ProviderPreferences>;
  isolation?: "local" | "worktree";
  launchTarget?: LaunchTarget;
}

export interface FormPreferences {
  provider?: string;
  providerPreferences?: Record<string, ProviderPreferences>;
  favoriteModels?: Array<{ provider: string; modelId: string }>;
  isolation?: "local" | "worktree";
  launchTarget?: LaunchTarget;
  /** Last-used choices scoped to `[serverId, projectId]`. */
  projectPreferences?: Record<string, ProjectFormPreferences>;
  /** Last-used host (`serverId`) keyed by grouped project `viewKey`. */
  projectHosts?: Record<string, string>;
}

// COMPAT(providerOptionControls): added in v0.15.0, remove after 2027-05-01. Preferences written
// before the rename stored the same record as `featureValues`.
function renameLegacyFeatureValues(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("featureValues" in value)) return value;
  const { featureValues, ...rest } = value as { featureValues: unknown } & Record<string, unknown>;
  return "options" in rest ? rest : { ...rest, options: featureValues };
}

const providerPreferencesSchema: z.ZodType<ProviderPreferences> = z.preprocess(
  renameLegacyFeatureValues,
  z.strictObject({
    model: z.string().optional(),
    mode: z.string().optional(),
    thinkingByModel: z.record(z.string(), z.string()).optional(),
    options: optionsSchema.optional(),
  }),
);

// COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Codex took `fast_mode`
// before `service_tier`; the daemon converts the option on every agent and profile it touches,
// and this is the one place the app reads a remembered value without the daemon in between. Keyed
// on the built-in provider id: a custom provider extending Codex keeps the old key and the daemon
// still converts it on create.
function convertLegacyCodexOptions(
  preferences: Record<string, ProviderPreferences>,
): Record<string, ProviderPreferences> {
  const codex = preferences.codex;
  if (!codex?.options || !("fast_mode" in codex.options)) return preferences;
  const { fast_mode: legacy, ...rest } = codex.options;
  const options =
    "service_tier" in rest || typeof legacy !== "boolean"
      ? rest
      : { ...rest, service_tier: legacy ? "fast" : "default" };
  return { ...preferences, codex: { ...codex, options } };
}

const launchTargetSchema: z.ZodType<LaunchTarget> = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("chat") }),
  z.strictObject({ kind: z.literal("terminal"), profileId: z.string() }),
]);

const providerPreferencesRecordSchema = z
  .record(z.string(), providerPreferencesSchema)
  .transform(convertLegacyCodexOptions);

const projectFormPreferencesSchema: z.ZodType<ProjectFormPreferences> = z.strictObject({
  provider: z.string().optional(),
  providerPreferences: providerPreferencesRecordSchema.optional(),
  isolation: z.enum(["local", "worktree"]).optional(),
  launchTarget: launchTargetSchema.optional(),
});

export const FormPreferencesSchema = z.strictObject({
  provider: z.string().optional(),
  providerPreferences: providerPreferencesRecordSchema.optional(),
  // COMPAT(agentProfileFavoriteMigration): favourites were removed in v0.3.2.
  // Keep the legacy payload alive until every capable host has had a chance to
  // import it; ordinary preference writes must not erase it first.
  favoriteModels: z
    .array(
      z.strictObject({
        provider: z.string(),
        modelId: z.string(),
      }),
    )
    .optional(),
  isolation: z.enum(["local", "worktree"]).optional(),
  // What the New workspace composer submits to: the chat agent (default) or a
  // terminal profile. See `@/new-workspace-launch` for resolution/fallback.
  launchTarget: launchTargetSchema.optional(),
  projectPreferences: z.record(z.string(), projectFormPreferencesSchema).optional(),
  projectHosts: z.record(z.string(), z.string().trim().min(1)).optional(),
}) satisfies z.ZodType<FormPreferences>;

const LegacyProviderPreferencesSchema = z.strictObject({
  model: z.string().optional(),
  mode: z.string().optional(),
  thinkingOptionId: z.string().optional(),
});

const LegacyFormPreferencesSchema = z
  .strictObject({
    workingDir: z.string().optional(),
    provider: z.string().optional(),
    serverId: z.string().optional(),
    providerPreferences: z.record(z.string(), LegacyProviderPreferencesSchema).optional(),
  })
  .transform(({ provider, providerPreferences }): FormPreferences => {
    const migratedProviderPreferences: Record<string, ProviderPreferences> = {};
    for (const [providerId, legacy] of Object.entries(providerPreferences ?? {})) {
      const model = legacy.model;
      migratedProviderPreferences[providerId] = {
        ...(model !== undefined ? { model } : {}),
        ...(legacy.mode !== undefined ? { mode: legacy.mode } : {}),
        ...(model !== undefined && legacy.thinkingOptionId !== undefined
          ? { thinkingByModel: { [model]: legacy.thinkingOptionId } }
          : {}),
      };
    }
    return {
      ...(provider !== undefined ? { provider } : {}),
      ...(providerPreferences !== undefined
        ? { providerPreferences: migratedProviderPreferences }
        : {}),
    };
  });

export const StoredFormPreferencesSchema: z.ZodType<FormPreferences> = z.union([
  FormPreferencesSchema,
  LegacyFormPreferencesSchema,
]);

export const DEFAULT_FORM_PREFERENCES: FormPreferences = {};

export function parseFormPreferences(value: unknown): FormPreferences {
  const result = StoredFormPreferencesSchema.safeParse(value);
  return result.success ? result.data : DEFAULT_FORM_PREFERENCES;
}

function mergeDefinedRecord<T>(
  existing: Record<string, T> | undefined,
  updates: Record<string, T> | undefined,
): Record<string, T> | undefined {
  if (updates === undefined) {
    return existing;
  }
  return {
    ...existing,
    ...updates,
  };
}

function applyProviderPreferenceUpdates(
  existing: ProviderPreferences,
  updates: Omit<Partial<ProviderPreferences>, "mode"> & { mode?: string | null },
): ProviderPreferences {
  const next: ProviderPreferences = { ...existing };
  const nextThinkingByModel = mergeDefinedRecord(existing.thinkingByModel, updates.thinkingByModel);
  const nextOptions = mergeDefinedRecord(existing.options, updates.options);

  if (updates.model !== undefined) {
    next.model = updates.model;
  }
  if (updates.mode === null) {
    delete next.mode;
  } else if (updates.mode !== undefined) {
    next.mode = updates.mode;
  }
  if (nextThinkingByModel !== undefined) {
    next.thinkingByModel = nextThinkingByModel;
  }
  if (nextOptions !== undefined) {
    next.options = nextOptions;
  }

  return next;
}

export function projectPreferenceKey(scope: FormPreferenceScope): string {
  return JSON.stringify([scope.serverId, scope.projectId]);
}

function normalizeScope(scope: FormPreferenceScope | null | undefined): FormPreferenceScope | null {
  if (!scope) return null;
  const serverId = scope.serverId.trim();
  const projectId = scope.projectId.trim();
  if (!serverId || !projectId) return null;
  return { serverId, projectId };
}

function mergeScopedProviderEntry(
  globalEntry: ProviderPreferences | undefined,
  scopedEntry: ProviderPreferences,
): ProviderPreferences {
  const thinkingByModel = mergeDefinedRecord(
    globalEntry?.thinkingByModel,
    scopedEntry.thinkingByModel,
  );
  const options = mergeDefinedRecord(globalEntry?.options, scopedEntry.options);
  return {
    ...globalEntry,
    ...scopedEntry,
    ...(thinkingByModel !== undefined ? { thinkingByModel } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

function mergeScopedProviderRecords(
  globalRecords: Record<string, ProviderPreferences> | undefined,
  scopedRecords: Record<string, ProviderPreferences> | undefined,
): Record<string, ProviderPreferences> | undefined {
  if (!scopedRecords) return globalRecords;
  const merged: Record<string, ProviderPreferences> = { ...globalRecords };
  for (const [providerId, scopedEntry] of Object.entries(scopedRecords)) {
    merged[providerId] = mergeScopedProviderEntry(globalRecords?.[providerId], scopedEntry);
  }
  return merged;
}

export function resolveScopedFormPreferences(
  preferences: FormPreferences,
  scope: FormPreferenceScope | null | undefined,
): FormPreferences {
  const normalized = normalizeScope(scope);
  if (!normalized) return preferences;
  const scoped = preferences.projectPreferences?.[projectPreferenceKey(normalized)];
  if (!scoped) return preferences;
  const providerPreferences = mergeScopedProviderRecords(
    preferences.providerPreferences,
    scoped.providerPreferences,
  );
  return {
    ...preferences,
    ...(scoped.provider !== undefined ? { provider: scoped.provider } : {}),
    ...(providerPreferences !== undefined ? { providerPreferences } : {}),
    ...(scoped.isolation !== undefined ? { isolation: scoped.isolation } : {}),
    ...(scoped.launchTarget !== undefined ? { launchTarget: scoped.launchTarget } : {}),
  };
}

function updateProjectPreferences(
  preferences: FormPreferences,
  scope: FormPreferenceScope | null | undefined,
  update: (current: ProjectFormPreferences) => ProjectFormPreferences,
): Record<string, ProjectFormPreferences> | undefined {
  const normalized = normalizeScope(scope);
  if (!normalized) return preferences.projectPreferences;
  const key = projectPreferenceKey(normalized);
  const existingProjects = preferences.projectPreferences ?? {};
  const existingProject = existingProjects[key] ?? {};
  return {
    ...existingProjects,
    [key]: update(existingProject),
  };
}

export function mergeScopedFormPreferences(args: {
  preferences: FormPreferences;
  scope?: FormPreferenceScope | null;
  updates: Pick<ProjectFormPreferences, "isolation" | "launchTarget">;
}): FormPreferences {
  const definedUpdates: Pick<ProjectFormPreferences, "isolation" | "launchTarget"> = {
    ...(args.updates.isolation !== undefined ? { isolation: args.updates.isolation } : {}),
    ...(args.updates.launchTarget !== undefined ? { launchTarget: args.updates.launchTarget } : {}),
  };
  if (Object.keys(definedUpdates).length === 0) {
    return args.preferences;
  }
  const projectPreferences = updateProjectPreferences(
    args.preferences,
    args.scope,
    (existingProject) => ({
      ...existingProject,
      ...definedUpdates,
    }),
  );
  return {
    ...args.preferences,
    ...definedUpdates,
    ...(projectPreferences !== undefined ? { projectPreferences } : {}),
  };
}

export function mergeProjectHostPreference(args: {
  preferences: FormPreferences;
  projectViewKey: string | null | undefined;
  serverId: string | null | undefined;
}): FormPreferences {
  const projectViewKey = args.projectViewKey?.trim() ?? "";
  const serverId = args.serverId?.trim() ?? "";
  if (!projectViewKey || !serverId) {
    return args.preferences;
  }
  if (args.preferences.projectHosts?.[projectViewKey] === serverId) {
    return args.preferences;
  }
  return {
    ...args.preferences,
    projectHosts: {
      ...args.preferences.projectHosts,
      [projectViewKey]: serverId,
    },
  };
}

export function mergeProviderPreferences(args: {
  preferences: FormPreferences;
  provider: AgentProvider;
  scope?: FormPreferenceScope | null;
  updates: Omit<Partial<ProviderPreferences>, "mode"> & { mode?: string | null };
}): FormPreferences {
  const { preferences, provider, scope, updates } = args;
  const existingProviderPreferences = preferences.providerPreferences ?? {};
  const existing = existingProviderPreferences[provider] ?? {};
  const projectPreferences = updateProjectPreferences(preferences, scope, (existingProject) => {
    const existingScopedProviders = existingProject.providerPreferences ?? {};
    const existingScopedProvider = existingScopedProviders[provider] ?? {};
    return {
      ...existingProject,
      provider,
      providerPreferences: {
        ...existingScopedProviders,
        [provider]: applyProviderPreferenceUpdates(existingScopedProvider, updates),
      },
    };
  });

  return {
    ...preferences,
    provider,
    providerPreferences: {
      ...existingProviderPreferences,
      [provider]: applyProviderPreferenceUpdates(existing, updates),
    },
    ...(projectPreferences !== undefined ? { projectPreferences } : {}),
  };
}

export function mergeCreateAgentSelectionPreferences(args: {
  preferences: FormPreferences;
  provider: AgentProvider | null;
  scope?: FormPreferenceScope | null;
  modelId?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  options?: Record<string, unknown>;
}): FormPreferences {
  if (!args.provider) {
    return args.preferences;
  }

  const modelId = args.modelId?.trim() ?? "";
  const modeId = args.modeId?.trim() ?? "";
  const thinkingOptionId = args.thinkingOptionId?.trim() ?? "";
  const options = optionsSchema.safeParse(args.options);

  return mergeProviderPreferences({
    preferences: args.preferences,
    provider: args.provider,
    scope: args.scope,
    updates: {
      model: modelId || undefined,
      mode: args.modeId === undefined ? undefined : modeId || null,
      ...(modelId && thinkingOptionId ? { thinkingByModel: { [modelId]: thinkingOptionId } } : {}),
      ...(options.success ? { options: options.data } : {}),
    },
  });
}

export function applyAgentProfilePreferences(args: {
  preferences: FormPreferences;
  scope?: FormPreferenceScope | null;
  previousProvider: AgentProvider | null;
  previousProviderModeIds: readonly string[];
  provider: AgentProvider;
  modelId: string;
  modeId: string;
  thinkingOptionId: string;
  options: Record<string, unknown>;
}): FormPreferences {
  let next = args.preferences;
  if (args.previousProvider) {
    const previousMode = resolveScopedFormPreferences(next, args.scope).providerPreferences?.[
      args.previousProvider
    ]?.mode;
    if (previousMode && !args.previousProviderModeIds.includes(previousMode)) {
      next = mergeProviderPreferences({
        preferences: next,
        provider: args.previousProvider,
        scope: args.scope,
        updates: { mode: null },
      });
    }
  }

  return mergeProviderPreferences({
    preferences: next,
    provider: args.provider,
    scope: args.scope,
    updates: {
      model: args.modelId || undefined,
      mode: args.modeId || null,
      ...(args.modelId && args.thinkingOptionId
        ? { thinkingByModel: { [args.modelId]: args.thinkingOptionId } }
        : {}),
      options: args.options,
    },
  });
}
