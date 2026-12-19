import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { PARENT_SESSION_ENV_VARS } from "../provider-launch-config.js";
import { createInstanceDirectories, type InstanceDirectories } from "./internal/directories.js";
import { createInstanceSecrets, type InstanceSecrets } from "./internal/secrets.js";

export { linkStaticEntries, SymlinkUnavailableError } from "./internal/symlinks.js";
export type { StaticEntryResult, StaticEntryStatus } from "./internal/symlinks.js";

/** The instance cannot launch until the user fixes its configuration. */
export class ProviderInstanceConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderInstanceConfigurationError";
  }
}

export interface ProviderInstanceStorage {
  directories: InstanceDirectories;
  secrets: InstanceSecrets;
}

/** The daemon-home files instances own: `providers/<id>/` and `provider-secrets.json`. */
export function createProviderInstanceStorage(options: {
  paseoHome: string;
}): ProviderInstanceStorage {
  return {
    directories: createInstanceDirectories(options.paseoHome),
    secrets: createInstanceSecrets(options.paseoHome),
  };
}

/** The user's saved configuration for one instance (`agents.providers.<id>`). */
export interface ProviderInstanceOverride {
  instanceDir?: true;
  instanceSettings?: Readonly<Record<string, JsonValue>>;
  env?: Readonly<Record<string, string>>;
}

/** How to launch the instance: the final environment and the arguments to add. */
export interface ProviderInstanceRuntime {
  env: Readonly<Record<string, string>>;
  args: readonly string[];
  credentialBindingKey?: string;
}

export interface ProviderInstancePort {
  /**
   * Resolve how the instance launches. Runs once and is shared by every caller until a secret
   * changes; a failure is not remembered. Rejects with `ProviderInstanceConfigurationError` when
   * the settings are invalid or a required secret is missing.
   */
  resolveRuntime(): Promise<ProviderInstanceRuntime>;
  /** What a client needs to edit this instance. Undefined when the provider declares no settings. */
  describeSettings(): Promise<ProviderInstanceSettingsSnapshot | undefined>;
  /** Store (string) or clear (null) secrets of declared secret fields. Returns which are set. */
  setSecrets(updates: Readonly<Record<string, string | null>>): Promise<Record<string, boolean>>;
  /** Run the provider's cleanup, then delete the instance's directory and secrets. */
  cleanup(): Promise<void>;
}

export interface CreateInProcessInstancePortOptions {
  id: string;
  baseProvider: string;
  hooks?: ProviderInstanceHooks;
  override: ProviderInstanceOverride;
  storage: ProviderInstanceStorage;
  /** The environment the instance's own layers are applied over, normally `process.env`. */
  baseEnv: Readonly<Record<string, string | undefined>>;
}

interface ResolvedRuntime {
  runtime: ProviderInstanceRuntime;
  resolved: ResolvedProviderInstance;
}

export function createInProcessInstancePort(
  options: CreateInProcessInstancePortOptions,
): ProviderInstancePort {
  const { id, baseProvider, hooks, override, storage, baseEnv } = options;
  const fields = hooks?.instanceSettings?.fields ?? [];
  const secretKeys = fields.filter((field) => field.type === "secret").map((field) => field.key);
  const secretKeySet = new Set(secretKeys);
  let pending: Promise<ResolvedRuntime> | undefined;

  // Secrets reach hooks only through `ctx.secrets`, so a secret saved in the settings is ignored.
  function savedSettings(): Record<string, JsonValue> {
    return Object.fromEntries(
      Object.entries(override.instanceSettings ?? {}).filter(([key]) => !secretKeySet.has(key)),
    );
  }

  function parseSettings(): Record<string, JsonValue> {
    const schema = hooks?.instanceSettings?.schema;
    if (!schema) return savedSettings();
    const parsed = schema.safeParse(savedSettings());
    if (!parsed.success) {
      throw new ProviderInstanceConfigurationError(
        `Provider "${id}" has invalid settings: ${parsed.error.message}`,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  function visibleFields(settings: Record<string, JsonValue>): ProviderConfigField[] {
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

  async function buildContext(
    settings: Record<string, JsonValue>,
    instanceDir: string | undefined,
  ): Promise<ProviderInstanceContext> {
    const stored = await storage.secrets.get(id);
    const secrets = Object.fromEntries(
      visibleFields(settings)
        .filter((field) => field.type === "secret" && stored[field.key] !== undefined)
        .map((field) => [field.key, stored[field.key]]),
    );
    return {
      id,
      baseProvider,
      ...(instanceDir ? { instanceDir } : {}),
      settings,
      secrets,
      env: override.env ?? {},
    };
  }

  function assertRequiredSecrets(
    settings: Record<string, JsonValue>,
    ctx: ProviderInstanceContext,
  ): void {
    const missing = visibleFields(settings).filter(
      (field) => field.type === "secret" && field.required && !ctx.secrets[field.key],
    );
    if (missing.length > 0) {
      throw new ProviderInstanceConfigurationError(
        `Provider "${id}" is missing required secrets: ${missing.map((f) => f.key).join(", ")}.`,
      );
    }
  }

  function layerEnv(resolved: ResolvedProviderInstance): Record<string, string> {
    const env: Record<string, string | undefined> = { ...baseEnv };
    for (const key of resolved.unsetEnv ?? []) delete env[key];
    Object.assign(env, resolved.env, override.env);
    for (const key of PARENT_SESSION_ENV_VARS) delete env[key];
    return Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  }

  async function resolve(): Promise<ResolvedRuntime> {
    const settings = parseSettings();
    const instanceDir = override.instanceDir ? await storage.directories.ensure(id) : undefined;
    const ctx = await buildContext(settings, instanceDir);
    assertRequiredSecrets(settings, ctx);
    const resolved = (await hooks?.resolveInstance?.(ctx)) ?? {};
    await hooks?.prepareInstance?.(ctx);
    return {
      resolved,
      runtime: {
        env: layerEnv(resolved),
        args: resolved.args ?? [],
        ...(resolved.credentialBindingKey
          ? { credentialBindingKey: resolved.credentialBindingKey }
          : {}),
      },
    };
  }

  return {
    resolveRuntime() {
      if (!pending) {
        const attempt: Promise<ResolvedRuntime> = resolve().catch((error: unknown) => {
          if (pending === attempt) pending = undefined;
          throw error;
        });
        pending = attempt;
      }
      return pending.then((result) => result.runtime);
    },

    async describeSettings() {
      if (!hooks?.instanceSettings) return undefined;
      const values = savedSettings();
      return {
        fields: [...fields],
        values: Object.fromEntries(
          Object.entries(values).filter(([key]) => fields.some((field) => field.key === key)),
        ),
        secretStatus: await storage.secrets.secretStatus(id, secretKeys),
      };
    },

    async setSecrets(updates) {
      const unknown = Object.keys(updates).filter((key) => !secretKeySet.has(key));
      if (unknown.length > 0) {
        throw new Error(`Provider "${id}" has no secret fields named: ${unknown.join(", ")}.`);
      }
      await storage.secrets.set(id, updates);
      pending = undefined;
      return storage.secrets.secretStatus(id, secretKeys);
    },

    async cleanup() {
      const instanceDir = override.instanceDir ? storage.directories.pathFor(id) : undefined;
      try {
        const settings = savedSettings();
        const ctx = await buildContext(settings, instanceDir);
        const resolved = pending
          ? (await pending).resolved
          : ((await hooks?.resolveInstance?.(ctx)) ?? {});
        await hooks?.cleanupInstance?.(ctx, resolved);
      } finally {
        pending = undefined;
        await storage.directories.remove(id);
        await storage.secrets.deleteInstance(id);
      }
    },
  };
}
