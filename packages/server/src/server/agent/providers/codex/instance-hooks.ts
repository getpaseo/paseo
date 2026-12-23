import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  DirectoryFieldValueSchema,
  type ProviderInstanceContext,
  type ProviderConfigField,
  type ProviderInstanceHooks,
} from "@getpaseo/plugin/server/provider";

import { writeFileAtomic } from "../../../atomic-file.js";
import {
  linkStaticEntries,
  ProviderInstanceConfigurationError,
} from "../../provider-instances/index.js";
import { codexInstanceHome, resolveCodexHomeDir } from "./home.js";
import { codexModelProvider, normalizeOpenAICompatibleBaseUrl } from "./model-provider.js";

const SettingsSchema = z.object({
  codexHome: DirectoryFieldValueSchema.optional(),
  credentialSource: z.enum(["cli_login", "api_key"]).default("cli_login"),
  baseUrl: z.string().trim().optional(),
  shareStaticConfig: z.boolean().default(false),
});

type Settings = z.infer<typeof SettingsSchema>;

const FIELDS: readonly ProviderConfigField[] = [
  {
    type: "directory",
    key: "codexHome",
    label: "Config folder",
    description: "Defaults to ~/.codex. Managed and Custom use a separate login and configuration.",
  },
  {
    type: "toggle",
    key: "shareStaticConfig",
    label: "Share instructions and skills",
    description: "Use the AGENTS.md, skills and rules of your main Codex setup.",
    default: false,
    visibleWhen: { key: "codexHome", equals: { mode: "managed" } },
  },
  {
    type: "select",
    key: "credentialSource",
    label: "Credential source",
    default: "cli_login",
    options: [
      { value: "cli_login", label: "CLI login" },
      { value: "api_key", label: "API key" },
    ],
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    required: true,
    visibleWhen: { key: "credentialSource", equals: "api_key" },
  },
  {
    type: "text",
    key: "baseUrl",
    label: "Base URL",
    description: "An OpenAI-compatible endpoint. Leave empty to use OpenAI.",
  },
];

/** What would sign a launch in, or send it somewhere else, behind the instance's back. */
const AMBIENT_AUTH_ENV = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
];

/** The entries of a Codex home that hold no login and no state. */
const STATIC_ENTRIES = ["AGENTS.md", "skills", "rules"];

const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Codex's built-in provider reads no API key from the environment, so these launch arguments
 * select one that does. The key stays in the environment and never reaches argv or disk.
 */
function apiKeyProviderArgs(instanceId: string, baseUrl: string): string[] {
  const { key, config } = codexModelProvider({
    providerId: instanceId,
    name: "OpenAI API key",
    baseUrl,
    usesEnvironmentKey: true,
  });
  const overrides = [
    ["model_provider", key],
    ...Object.entries(config).map(([name, value]) => [`model_providers.${key}.${name}`, value]),
  ];
  return overrides.flatMap(([name, value]) => ["-c", `${name}=${JSON.stringify(value)}`]);
}

async function readIfPresent(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Keep the login in `auth.json` inside the Codex home, unless the user chose another store. */
async function keepLoginInFile(codexHome: string): Promise<void> {
  const file = path.join(codexHome, "config.toml");
  const config = (await readIfPresent(file)).replace(/^\uFEFF/, "");
  if (/^[ \t]*["']?cli_auth_credentials_store["']?[ \t]*=/m.test(config)) return;
  // A top-level key has to come before the first table, so it goes first.
  await writeFileAtomic(file, `cli_auth_credentials_store = "file"\n${config}`);
}

function instanceHome(context: ProviderInstanceContext) {
  if (!context.directories.codexHome) return undefined;
  const home = codexInstanceHome(context);
  if (home?.path === "")
    throw new ProviderInstanceConfigurationError(
      `Provider "${context.id}" sets an empty CODEX_HOME in env, which would use your main account. Remove it.`,
    );
  return home;
}

export interface CodexInstanceHookOptions {
  /** The environment that locates the user's own Codex home. */
  env?: NodeJS.ProcessEnv;
}

export function createCodexInstanceHooks(
  options: CodexInstanceHookOptions = {},
): ProviderInstanceHooks<Settings> {
  const { env: userEnv = process.env } = options;

  return {
    instanceSettings: { fields: FIELDS, schema: SettingsSchema },

    resolveInstance(context) {
      const { id, settings, secrets, env: instanceEnv } = context;
      const home = instanceHome(context);
      const { credentialSource, baseUrl } = settings;
      const env: Record<string, string> = {};
      if (home) env.CODEX_HOME = home.path;
      let args: string[] = [];
      if (baseUrl) env.OPENAI_BASE_URL = baseUrl;
      if (credentialSource === "api_key") {
        if (secrets.apiKey) env.OPENAI_API_KEY = secrets.apiKey;
        const endpoint = instanceEnv.OPENAI_BASE_URL ?? baseUrl ?? "";
        args = apiKeyProviderArgs(
          id,
          normalizeOpenAICompatibleBaseUrl(endpoint) ?? OPENAI_BASE_URL,
        );
      }
      const usesAmbientLogin = !home && credentialSource === "cli_login";
      return { env, unsetEnv: usesAmbientLogin ? [] : AMBIENT_AUTH_ENV, args };
    },

    async prepareInstance(context) {
      const home = instanceHome(context);
      if (home?.mode !== "managed") return;
      await keepLoginInFile(home.path);
      if (!context.settings.shareStaticConfig) return;
      await linkStaticEntries({
        sourceDir: resolveCodexHomeDir(userEnv),
        targetDir: home.path,
        entries: STATIC_ENTRIES,
      });
    },

    signInCommand(context) {
      const home = instanceHome(context);
      if (!home || context.settings.credentialSource !== "cli_login") return undefined;
      return [`CODEX_HOME=${home.path}`, "codex", "login"];
    },
  };
}

export const codexInstanceHooks = createCodexInstanceHooks();
