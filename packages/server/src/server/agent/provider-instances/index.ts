import { expandTilde } from "../../../utils/path.js";
import path from "node:path";
import {
  DirectoryFieldValueSchema,
  publicProviderSettings,
} from "@getpaseo/protocol/provider-config";
import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  ProviderInstanceSettingsSnapshot,
  ProviderOverride,
} from "@getpaseo/protocol/provider-config";
import {
  ProviderInstanceConfigurationError,
  type InstanceHookAdapter,
  type InstanceHookView,
} from "./internal/hook-adapter.js";
import { missingRequiredSecrets, missingSecretsMessage } from "./internal/fields.js";
import { createInProcessAdapter } from "./internal/in-process-adapter.js";
import { formatSignInCommand } from "./internal/sign-in-command.js";
import { createWorkerInstanceAdapter } from "./internal/worker-adapter.js";
import type { WorkerInstanceCall, WorkerInstanceMetadata } from "./worker.js";
import {
  createProviderInstanceStorage,
  type InstanceState,
  type OwnedInstanceAccess,
  type ProviderInstanceStorage,
} from "./internal/storage.js";

export { applyInstanceRuntime, createInstanceRuntimeClient } from "./internal/runtime-client.js";
export type { InstanceRuntimeClientOptions } from "./internal/runtime-client.js";
export type { WorkerInstanceCall, WorkerInstanceMetadata } from "./worker.js";
export { selectInstanceHome } from "./internal/home.js";

export { linkStaticEntries, SymlinkUnavailableError } from "./internal/symlinks.js";
export type { StaticEntryResult, StaticEntryStatus } from "./internal/symlinks.js";
export { providerInstancesSchema } from "./internal/secrets.js";
export { createProviderInstanceStorage, ProviderInstanceConfigurationError };
export type { InstanceState, OwnedInstanceAccess, ProviderInstanceStorage };
export type {
  InstanceHookAdapter,
  InstanceHookInput,
  InstanceHookView,
} from "./internal/hook-adapter.js";

/** The user's saved configuration for one instance (`agents.providers.<id>`). */
export type ProviderInstanceOverride = Readonly<Pick<ProviderOverride, "instanceSettings" | "env">>;

/**
 * What the instance adds to a launch. `env` ends with the user's own `agents.providers.<id>.env`, so
 * that wins over what the provider resolved. The launcher layers it over what the launch inherits:
 * the process environment and configured provider settings, then `unsetEnv`, then `env`.
 */
export interface ProviderInstanceRuntime {
  env: Readonly<Record<string, string>>;
  unsetEnv: readonly string[];
  args: readonly string[];
}

export interface ProviderInstancePort {
  readonly directories: ProviderInstanceContext["directories"];
  readonly hasConfiguredDirectory: boolean;
  readonly selectedManagedDirPath: string | undefined;
  /** What the user set in this instance's own `env`. Every resolved runtime already ends with it. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Resolve how the instance launches. Runs once and is shared by every caller until a secret
   * changes, and never answers with what was resolved for replaced secrets; a failure is not
   * remembered. Rejects with `ProviderInstanceConfigurationError` when
   * the settings are invalid or a required secret is missing.
   */
  resolveRuntime(): Promise<ProviderInstanceRuntime>;
  /**
   * The settings this instance launches with: declared fields as the provider's schema accepted
   * them, defaults included, and never a secret. Undefined when the provider declares no settings.
   * Rejects like `resolveRuntime`.
   */
  validatedSettings(): Promise<Record<string, JsonValue> | undefined>;
  /**
   * The line a user pastes into a terminal to sign this instance in, when the provider has one. A
   * command that would carry a secret is never offered.
   */
  signInCommand(): Promise<string | undefined>;
  /** What a client needs to edit this instance. Undefined when the provider declares no settings. */
  describeSettings(): Promise<ProviderInstanceSettingsSnapshot | undefined>;
  /**
   * What `describeSettings` answers, without reading anything: this port's saved values, with the
   * secrets last found set for the instance on the port this one replaces.
   */
  inheritSettings(
    previous: ProviderInstanceSettingsSnapshot,
  ): ProviderInstanceSettingsSnapshot | undefined;
  /** Store (string) or clear (null) secrets of declared secret fields. Returns which are set. */
  setSecrets(updates: Readonly<Record<string, string | null>>): Promise<Record<string, boolean>>;
  /** Run the provider's cleanup, then delete the instance's directory and secrets. */
  cleanup(): Promise<void>;
}

/** What a provider needs to build the port of one configured instance. */
export interface CreateProviderInstancePortInput {
  id: string;
  baseProvider: string;
  /** The provider's name as settings show it. Read at each use: a rename keeps the port. */
  label: () => string;
  override: ProviderInstanceOverride;
  storage: ProviderInstanceStorage;
}

export interface CreateInstancePortOptions extends CreateProviderInstancePortInput {
  adapter: InstanceHookAdapter;
}

export interface CreateInProcessInstancePortOptions extends CreateProviderInstancePortInput {
  hooks?: ProviderInstanceHooks;
}

/** The port of an instance whose hooks run in the daemon, validated here against their schema. */
export function createInProcessInstancePort(
  options: CreateInProcessInstancePortOptions,
): ProviderInstancePort {
  const { hooks, ...input } = options;
  return createInstancePort({ ...input, adapter: createInProcessAdapter({ id: input.id, hooks }) });
}

/**
 * Delete the saved files and secrets of an instance that has no live port, such as a plugin's own
 * ID while the plugin is offline. The provider's cleanup hook cannot run without the plugin, so
 * only what the daemon stored is removed.
 */
export function removeSavedInstance(
  input: Pick<CreateProviderInstancePortInput, "id" | "baseProvider" | "storage">,
): Promise<void> {
  return createInProcessInstancePort({ ...input, label: () => input.id, override: {} }).cleanup();
}

export interface CreateWorkerInstancePortOptions extends CreateProviderInstancePortInput {
  metadata: WorkerInstanceMetadata;
  call: WorkerInstanceCall;
}

/** The port of an instance whose hooks run in a plugin's worker, which validates its settings. */
export function createWorkerInstancePort(
  options: CreateWorkerInstancePortOptions,
): ProviderInstancePort {
  const { metadata, call, ...input } = options;
  return createInstancePort({
    ...input,
    adapter: createWorkerInstanceAdapter({ id: input.id, metadata, call }),
  });
}

interface ResolvedRuntime {
  runtime: ProviderInstanceRuntime;
  resolved: ResolvedProviderInstance;
  /** The settings and secrets this was resolved with. */
  view: InstanceHookView;
}

/** The port of one instance: storage, ownership and sequencing, over hooks the adapter invokes. */
export function createInstancePort(options: CreateInstancePortOptions): ProviderInstancePort {
  const { id, baseProvider, label, adapter, override, storage } = options;
  const fields = adapter.fields ?? [];
  const directoryFields = fields.filter((field) => field.type === "directory");
  const secretKeys = fields.filter((field) => field.type === "secret").map((field) => field.key);
  const secretKeySet = new Set(secretKeys);
  const env = override.env ?? {};
  let pending: Promise<ResolvedRuntime> | undefined;
  // Moves on every secret change; what started under an earlier one is stale.
  let secretsVersion = 0;
  // Preparations write files, one at a time, so the newest secrets are the last ones written.
  let preparing: Promise<unknown> = Promise.resolve();
  // Claimed on first use: building a port must not displace the one in service for this ID, since
  // a rebuilt registry keeps the old definition of every provider that did not change.
  let claimed: InstanceState | undefined;
  function state(): InstanceState {
    claimed ??= storage.forInstance(id, baseProvider);
    return claimed;
  }
  function assertNotRemoved(): void {
    if (state().isRetired()) {
      throw new ProviderInstanceConfigurationError(`Provider "${id}" was removed.`);
    }
  }

  // Secrets reach hooks only through `ctx.secrets`, so a secret saved in the settings is ignored.
  function savedSettings(): Record<string, JsonValue> {
    return Object.fromEntries(
      Object.entries(override.instanceSettings ?? {}).filter(([key]) => !secretKeySet.has(key)),
    );
  }

  async function readView(): Promise<InstanceHookView> {
    return await adapter.contextFor({
      settings: savedSettings(),
      stored: await state().readSecrets(),
    });
  }

  function resolveDirectories(
    settings: InstanceHookView["settings"],
    source: "saved" | "validated",
  ): ProviderInstanceContext["directories"] {
    const entries = directoryFields.flatMap(({ key }) => {
      const value = settings[key];
      if (value === undefined || !Object.hasOwn(settings, key)) return [];
      const parsed = DirectoryFieldValueSchema.safeParse(value);
      if (!parsed.success) {
        // A bad saved path must not prevent registry construction and repair in Settings.
        if (source === "saved") return [];
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" has an invalid directory setting "${key}".`,
        );
      }
      const choice = parsed.data;
      const resolved =
        choice.mode === "managed"
          ? storage.directoryPath(id)
          : path.resolve(expandTilde(choice.path));
      return [[key, { mode: choice.mode, path: resolved }] as const];
    });
    return Object.fromEntries(entries);
  }

  function contextFrom(view: InstanceHookView): ProviderInstanceContext {
    return {
      id,
      baseProvider,
      directories: resolveDirectories(view.settings, "validated"),
      settings: view.settings,
      secrets: view.secrets,
      env,
    };
  }

  function snapshotOf(
    declared: NonNullable<InstanceHookAdapter["fields"]>,
    secretStatus: Record<string, boolean>,
  ): ProviderInstanceSettingsSnapshot {
    return {
      ...(directoryFields.length ? { managedDirPath: storage.directoryPath(id) } : {}),
      fields: [...declared],
      values: publicProviderSettings(declared, override.instanceSettings ?? {}),
      secretStatus,
    };
  }

  function assertLaunchable(view: InstanceHookView): void {
    const missing = missingRequiredSecrets(fields, view.settings, view.secrets);
    if (missing.length > 0) {
      throw new ProviderInstanceConfigurationError(missingSecretsMessage(label(), missing));
    }
  }

  function prepareInOrder(ctx: ProviderInstanceContext, startedAt: number): Promise<void> {
    const previous = preparing;
    const run = (async () => {
      await previous;
      assertNotRemoved();
      if (startedAt === secretsVersion) await adapter.prepare?.(ctx);
    })();
    preparing = run.catch(() => {});
    return run;
  }

  async function resolve(startedAt: number): Promise<ResolvedRuntime> {
    const view = await readView();
    assertLaunchable(view);
    assertNotRemoved();
    const ctx = contextFrom(view);
    if (Object.values(ctx.directories).some((directory) => directory?.mode === "managed")) {
      await state().ensureDirectory();
    }
    const resolved = (await adapter.resolve?.(ctx)) ?? {};
    await prepareInOrder(ctx, startedAt);
    return {
      resolved,
      view,
      runtime: {
        env: { ...resolved.env, ...env },
        unsetEnv: resolved.unsetEnv ?? [],
        args: resolved.args ?? [],
      },
    };
  }

  function resolveOnce(): Promise<ResolvedRuntime> {
    assertNotRemoved();
    if (!pending) {
      const attempt: Promise<ResolvedRuntime> = resolve(secretsVersion).catch((error: unknown) => {
        if (pending === attempt) pending = undefined;
        throw error;
      });
      pending = state().track(attempt);
    }
    return pending;
  }

  /** Resolve for the secrets stored now: an answer a secret change overtook is discarded. */
  async function resolveCurrent(): Promise<ResolvedRuntime> {
    for (;;) {
      const startedAt = secretsVersion;
      try {
        const result = await resolveOnce();
        if (startedAt === secretsVersion) return result;
      } catch (error) {
        if (startedAt === secretsVersion) throw error;
      }
    }
  }

  async function signInLine(
    command: NonNullable<InstanceHookAdapter["signInCommand"]>,
  ): Promise<string | undefined> {
    // The secrets the launch was resolved with, so what it carries is what gets looked for.
    const { resolved, view } = await resolveCurrent();
    const argv = await command(contextFrom(view), resolved);
    const secrets = Object.values(view.secrets).filter((secret): secret is string => !!secret);
    const carriesSecret = argv?.some((entry) => secrets.some((secret) => entry.includes(secret)));
    if (!argv || carriesSecret) return undefined;
    return formatSignInCommand(argv);
  }

  /**
   * Run the provider's cleanup with what this instance owns. State recorded under another
   * provider is not this instance's: the hook never sees its secrets or directory.
   */
  async function runCleanupHook(
    inFlight: Promise<ResolvedRuntime> | undefined,
    owned: OwnedInstanceAccess,
  ): Promise<void> {
    if (!adapter.cleanup) return;
    const stored = await owned.readSecrets();
    if (!stored) return;
    const view = await adapter.contextFor({ settings: savedSettings(), stored });
    const context = contextFrom(view);
    // A managed selection can have failed exclusive creation over a user-owned folder.
    const ctx = (await owned.ownsDirectory())
      ? { ...context, managedDirPath: storage.directoryPath(id) }
      : {
          ...context,
          directories: Object.fromEntries(
            Object.entries(context.directories).filter(([, dir]) => dir?.mode === "custom"),
          ),
        };
    await adapter.cleanup(ctx, await resolvedForCleanup(inFlight, view, ctx));
  }

  /**
   * What the provider's cleanup receives. Cleanup also runs for an instance that can no longer
   * launch, such as one whose required key was cleared: its resolve hook is not run, and cleanup
   * gets an empty result.
   */
  async function resolvedForCleanup(
    inFlight: Promise<ResolvedRuntime> | undefined,
    view: InstanceHookView,
    ctx: ProviderInstanceContext,
  ): Promise<ResolvedProviderInstance> {
    try {
      if (inFlight) return (await inFlight).resolved;
      assertLaunchable(view);
      return (await adapter.resolve?.(ctx)) ?? {};
    } catch {
      return {};
    }
  }

  return {
    get hasConfiguredDirectory() {
      return Object.keys(this.directories).length > 0;
    },
    get selectedManagedDirPath() {
      return Object.values(this.directories).some((dir) => dir?.mode === "managed")
        ? storage.directoryPath(id)
        : undefined;
    },
    get directories() {
      return resolveDirectories(savedSettings(), "saved");
    },

    env,

    async resolveRuntime() {
      return (await resolveCurrent()).runtime;
    },

    async validatedSettings() {
      if (!adapter.fields) return undefined;
      return publicProviderSettings(fields, (await resolveCurrent()).view.settings);
    },

    async signInCommand() {
      if (!adapter.signInCommand) return undefined;
      return state().track(signInLine(adapter.signInCommand));
    },

    async describeSettings() {
      if (!adapter.fields) return undefined;
      return snapshotOf(adapter.fields, await state().secretStatus(secretKeys));
    },

    inheritSettings(previous) {
      if (!adapter.fields) return undefined;
      const secretStatus = secretKeys.map((key) => [key, previous.secretStatus[key] ?? false]);
      return snapshotOf(adapter.fields, Object.fromEntries(secretStatus));
    },

    async setSecrets(updates) {
      const unknown = Object.keys(updates).filter((key) => !secretKeySet.has(key));
      if (unknown.length > 0) {
        throw new Error(`Provider "${id}" has no secret fields named: ${unknown.join(", ")}.`);
      }
      return state().track(
        (async () => {
          await state().setSecrets(updates);
          secretsVersion += 1;
          pending = undefined;
          return state().secretStatus(secretKeys);
        })(),
      );
    },

    async cleanup() {
      // Read before the retirement starts: a launch that begins later must not hold it up.
      const inFlight = pending;
      // Only the deletion blocks a replacement. A provider hook that fails leaves the daemon's
      // files removed, and the failure is reported once they are.
      await state().retire(async (owned) => {
        try {
          await runCleanupHook(inFlight, owned);
        } finally {
          pending = undefined;
        }
      });
    },
  };
}
