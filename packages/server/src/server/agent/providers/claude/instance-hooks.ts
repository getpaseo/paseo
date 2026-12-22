import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { ProviderConfigField, ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";

import { linkStaticEntries, resolveInstanceHome } from "../../provider-instances/index.js";
import { claudeConfigDir } from "./project-dir.js";

const SettingsSchema = z.object({
  authMode: z.enum(["subscription", "api_key", "oauth_token"]).default("subscription"),
  baseUrl: z.string().trim().optional(),
  shareStaticConfig: z.boolean().default(false),
});

type Settings = z.infer<typeof SettingsSchema>;

const FIELDS: readonly ProviderConfigField[] = [
  {
    type: "select",
    key: "authMode",
    label: "Sign-in method",
    default: "subscription",
    options: [
      { value: "subscription", label: "Claude subscription" },
      { value: "api_key", label: "API key / custom endpoint" },
      { value: "oauth_token", label: "OAuth token" },
    ],
  },
  {
    type: "text",
    key: "baseUrl",
    label: "Base URL",
    description: "An Anthropic-compatible endpoint. Leave empty to use Anthropic.",
    visibleWhen: { key: "authMode", equals: "api_key" },
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    required: true,
    visibleWhen: { key: "authMode", equals: "api_key" },
  },
  {
    type: "secret",
    key: "oauthToken",
    label: "OAuth token",
    required: true,
    visibleWhen: { key: "authMode", equals: "oauth_token" },
  },
  {
    type: "toggle",
    key: "shareStaticConfig",
    label: "Share instructions and skills",
    description: "Use the CLAUDE.md, skills, commands, agents and rules of your main Claude setup.",
    default: false,
  },
];

/** What would sign a launch in, or send it somewhere else, behind the instance's back. */
const AMBIENT_AUTH_ENV = [
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/** The entries of a Claude config directory that hold no login and no state. */
const STATIC_ENTRIES = ["CLAUDE.md", "skills", "commands", "agents", "rules"];

/** The exit status of `security` when the Keychain has no such item. */
const KEYCHAIN_ITEM_NOT_FOUND = 44;

const execFileAsync = promisify(execFile);

async function runSecurityCommand(args: string[]): Promise<void> {
  await execFileAsync("security", args, { timeout: 10_000 });
}

/**
 * The Keychain item Claude Code keeps a login in when `CLAUDE_CONFIG_DIR` is `configDir`. The
 * Claude usage plugin reads the same item; both pin its name in their tests.
 */
function keychainService(configDir: string): string {
  return `Claude Code-credentials-${hashAccountKey(configDir.normalize("NFC")).slice(0, 8)}`;
}

/**
 * The directories of an isolated instance: its config home, and the store Claude keeps the login in.
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` picks that store ahead of `CLAUDE_CONFIG_DIR`, so it is the home
 * unless the instance's own env names another.
 */
function resolveDirectories(context: Parameters<typeof resolveInstanceHome>[0]) {
  const home = resolveInstanceHome(context, "CLAUDE_CONFIG_DIR");
  if (!home) return undefined;
  const store = resolveInstanceHome(
    { ...context, instanceDir: home.path },
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  );
  return store && { home, loginStore: store.path };
}

export interface ClaudeInstanceHookOptions {
  /** The environment that locates the user's own Claude config directory. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Runs macOS `security` with these arguments; rejects with its exit status as `code`. */
  runSecurity?: (args: string[]) => Promise<void>;
}

export function createClaudeInstanceHooks(
  options: ClaudeInstanceHookOptions = {},
): ProviderInstanceHooks<Settings> {
  const {
    env: userEnv = process.env,
    platform = process.platform,
    runSecurity = runSecurityCommand,
  } = options;

  return {
    instanceSettings: { fields: FIELDS, schema: SettingsSchema },

    resolveInstance(context) {
      const { instanceDir, settings, secrets } = context;
      const directories = resolveDirectories(context);
      const { authMode, baseUrl } = settings;
      const env: Record<string, string> = {};
      if (instanceDir) env.CLAUDE_CONFIG_DIR = instanceDir;
      if (authMode === "api_key") {
        if (secrets.apiKey) env.ANTHROPIC_API_KEY = secrets.apiKey;
        if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
      }
      if (authMode === "oauth_token" && secrets.oauthToken) {
        env.CLAUDE_CODE_OAUTH_TOKEN = secrets.oauthToken;
      }
      const usesAmbientLogin = !directories && authMode === "subscription";
      return { env, unsetEnv: usesAmbientLogin ? [] : AMBIENT_AUTH_ENV };
    },

    async prepareInstance(context) {
      const home = resolveDirectories(context)?.home;
      if (!home?.managed || !context.settings.shareStaticConfig) return;
      await linkStaticEntries({
        sourceDir: claudeConfigDir(userEnv),
        targetDir: home.path,
        entries: STATIC_ENTRIES,
      });
    },

    signInCommand(context) {
      const directories = resolveDirectories(context);
      if (!directories || context.settings.authMode !== "subscription") return undefined;
      // The terminal it is pasted into may export either variable, so the command sets both.
      return [
        `CLAUDE_CONFIG_DIR=${directories.home.path}`,
        `CLAUDE_SECURESTORAGE_CONFIG_DIR=${directories.loginStore}`,
        "claude",
        "auth",
        "login",
      ];
    },

    async cleanupInstance({ instanceDir }) {
      // On macOS the login lives in the Keychain, outside the directory Paseo removes.
      if (platform !== "darwin" || !instanceDir) return;
      try {
        await runSecurity(["delete-generic-password", "-s", keychainService(instanceDir)]);
      } catch (error) {
        if ((error as { code?: unknown }).code !== KEYCHAIN_ITEM_NOT_FOUND) throw error;
      }
    },
  };
}

export const claudeInstanceHooks = createClaudeInstanceHooks();
