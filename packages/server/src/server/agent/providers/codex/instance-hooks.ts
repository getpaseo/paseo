import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProviderConfigField, ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";

import { writeFileAtomic } from "../../../atomic-file.js";
import {
  linkStaticEntries,
  ProviderInstanceConfigurationError,
} from "../../provider-instances/index.js";
import { resolveCodexHomeDir } from "./home.js";
import { codexModelProvider, normalizeOpenAICompatibleBaseUrl } from "./model-provider.js";

const SettingsSchema = z.object({
  authMode: z.enum(["subscription", "api_key"]).default("subscription"),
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
      { value: "subscription", label: "ChatGPT subscription" },
      { value: "api_key", label: "API key / custom endpoint" },
    ],
  },
  {
    type: "text",
    key: "baseUrl",
    label: "Base URL",
    description: "An OpenAI-compatible endpoint. Leave empty to use OpenAI.",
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
    type: "toggle",
    key: "shareStaticConfig",
    label: "Share instructions and skills",
    description: "Use the AGENTS.md, skills and rules of your main Codex setup.",
    default: false,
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

    resolveInstance({ id, instanceDir, settings, secrets, env: instanceEnv }) {
      // The instance's own env wins at launch, and an empty value reads as the main home.
      if (instanceDir && instanceEnv.CODEX_HOME === "") {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" sets an empty CODEX_HOME in env, which would use your main Codex account. Remove it.`,
        );
      }
      const { authMode, baseUrl } = settings;
      const env: Record<string, string> = {};
      if (instanceDir) env.CODEX_HOME = instanceDir;
      let args: string[] = [];
      if (authMode === "api_key") {
        if (secrets.apiKey) env.OPENAI_API_KEY = secrets.apiKey;
        if (baseUrl) env.OPENAI_BASE_URL = baseUrl;
        const endpoint = instanceEnv.OPENAI_BASE_URL ?? baseUrl ?? "";
        args = apiKeyProviderArgs(
          id,
          normalizeOpenAICompatibleBaseUrl(endpoint) ?? OPENAI_BASE_URL,
        );
      }
      const usesAmbientLogin = !instanceDir && authMode === "subscription";
      return { env, unsetEnv: usesAmbientLogin ? [] : AMBIENT_AUTH_ENV, args };
    },

    async prepareInstance({ instanceDir, settings, env: instanceEnv }) {
      // A home the user chose in the instance's own env is theirs to set up.
      if (!instanceDir || instanceEnv.CODEX_HOME) return;
      await keepLoginInFile(instanceDir);
      if (!settings.shareStaticConfig) return;
      await linkStaticEntries({
        sourceDir: resolveCodexHomeDir(userEnv),
        targetDir: instanceDir,
        entries: STATIC_ENTRIES,
      });
    },

    signInCommand({ instanceDir, settings, env: instanceEnv }) {
      if (!instanceDir || settings.authMode !== "subscription") return undefined;
      // The instance's own env wins at launch, so sign in to the home it names.
      return [`CODEX_HOME=${instanceEnv.CODEX_HOME || instanceDir}`, "codex", "login"];
    },
  };
}

export const codexInstanceHooks = createCodexInstanceHooks();
