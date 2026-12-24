import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  DirectoryFieldValueSchema,
  type ProviderInstanceContext,
  type ProviderConfigField,
  type ProviderInstanceHooks,
} from "@getpaseo/plugin/server/provider";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";

import { linkStaticEntries, selectInstanceHome } from "../../provider-instances/index.js";
import { claudeConfigDir } from "./project-dir.js";

const SettingsSchema = z.object({
  configDir: DirectoryFieldValueSchema.optional(),
  credentialSource: z.enum(["cli_login", "api_key", "oauth_token"]).default("cli_login"),
  baseUrl: z.string().trim().optional(),
  shareStaticConfig: z.boolean().default(false),
});

type Settings = z.infer<typeof SettingsSchema>;

const FIELDS: readonly ProviderConfigField[] = [
  {
    type: "directory",
    key: "configDir",
    label: "Config folder",
    description:
      "Defaults to ~/.claude. Managed and Custom use a separate login and configuration.",
  },
  {
    type: "toggle",
    key: "shareStaticConfig",
    label: "Share instructions and skills",
    description: "Use the CLAUDE.md, skills, commands, agents and rules of your main Claude setup.",
    default: false,
    visibleWhen: { key: "configDir", equals: { mode: "managed" } },
  },
  {
    type: "select",
    key: "credentialSource",
    label: "Credential source",
    default: "cli_login",
    options: [
      { value: "cli_login", label: "CLI login" },
      { value: "api_key", label: "API key" },
      { value: "oauth_token", label: "OAuth token" },
    ],
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    visibleWhen: { key: "credentialSource", equals: "api_key" },
  },
  {
    type: "secret",
    key: "oauthToken",
    label: "OAuth token",
    visibleWhen: { key: "credentialSource", equals: "oauth_token" },
  },
  {
    type: "text",
    key: "baseUrl",
    label: "Base URL",
    description: "An Anthropic-compatible endpoint. Leave empty to use Anthropic.",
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

/** A login store inside the config folder that nothing signs in to, so Claude finds no login. */
const EMPTY_LOGIN_STORE = "paseo-no-login";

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
function resolveDirectories(context: ProviderInstanceContext) {
  const home = selectInstanceHome(
    context,
    "CLAUDE_CONFIG_DIR",
    context.directories.configDir,
  ).forLaunch(context.id);
  if (!home) return undefined;
  const store = selectInstanceHome(context, "CLAUDE_SECURESTORAGE_CONFIG_DIR", home).forLaunch(
    context.id,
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
      const {
        directories: { configDir },
        settings,
        secrets,
      } = context;
      const directories = resolveDirectories(context);
      const { credentialSource, baseUrl } = settings;
      const env: Record<string, string> = {};
      if (configDir) env.CLAUDE_CONFIG_DIR = configDir.path;
      if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
      if (credentialSource === "api_key" && secrets.apiKey) {
        env.ANTHROPIC_API_KEY = secrets.apiKey;
      }
      if (credentialSource === "oauth_token" && secrets.oauthToken) {
        env.CLAUDE_CODE_OAUTH_TOKEN = secrets.oauthToken;
      }
      // With no key or token entered, Claude falls back to the login on disk. An endpoint the user
      // named must never receive that login, so such a launch looks for it where there is none.
      const wouldSendStoredLoginToBaseUrl =
        credentialSource !== "cli_login" &&
        !env.ANTHROPIC_API_KEY &&
        !env.CLAUDE_CODE_OAUTH_TOKEN &&
        Boolean(context.env.ANTHROPIC_BASE_URL ?? baseUrl);
      if (wouldSendStoredLoginToBaseUrl) {
        const configHome = directories?.home.path ?? claudeConfigDir(userEnv);
        env.CLAUDE_SECURESTORAGE_CONFIG_DIR = path.join(configHome, EMPTY_LOGIN_STORE);
      }
      const usesAmbientLogin = !directories && credentialSource === "cli_login";
      return { env, unsetEnv: usesAmbientLogin ? [] : AMBIENT_AUTH_ENV };
    },

    async prepareInstance(context) {
      const home = resolveDirectories(context)?.home;
      if (home?.mode !== "managed" || !context.settings.shareStaticConfig) return;
      await linkStaticEntries({
        sourceDir: claudeConfigDir(userEnv),
        targetDir: home.path,
        entries: STATIC_ENTRIES,
      });
    },

    signInCommand(context) {
      const directories = resolveDirectories(context);
      if (!directories || context.settings.credentialSource !== "cli_login") return undefined;
      // The terminal it is pasted into may export either variable, so the command sets both.
      return [
        `CLAUDE_CONFIG_DIR=${directories.home.path}`,
        `CLAUDE_SECURESTORAGE_CONFIG_DIR=${directories.loginStore}`,
        "claude",
        "auth",
        "login",
      ];
    },

    async cleanupInstance({ managedDirPath }) {
      // On macOS the login lives in the Keychain, outside the directory Paseo removes.
      if (platform !== "darwin" || !managedDirPath) return;
      try {
        await runSecurity(["delete-generic-password", "-s", keychainService(managedDirPath)]);
      } catch (error) {
        if ((error as { code?: unknown }).code !== KEYCHAIN_ITEM_NOT_FOUND) throw error;
      }
    },
  };
}

export const claudeInstanceHooks = createClaudeInstanceHooks();
