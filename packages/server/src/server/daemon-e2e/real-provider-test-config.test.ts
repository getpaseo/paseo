import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real-provider tests read the Pi auth store from the home directory at import time, so each test
// points the home at an empty directory and imports a fresh copy of the module.
let home: string;

async function loadConfig() {
  vi.resetModules();
  return await import("./real-provider-test-config.js");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "paseo-real-provider-config-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("real provider test config", () => {
  it("routes Claude through OpenRouter and never forwards other Anthropic credentials", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-test-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-from-shell");
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-from-shell");
    const { getRealProviderRuntimeSettings } = await loadConfig();

    const env = getRealProviderRuntimeSettings("claude").env;

    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      ANTHROPIC_AUTH_TOKEN: "or-test-key",
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("routes Codex through OpenRouter and never forwards a shell OpenAI key", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "or-test-key");
    vi.stubEnv("OPENAI_API_KEY", "openai-from-shell");
    const { getRealProviderRuntimeSettings } = await loadConfig();

    expect(getRealProviderRuntimeSettings("codex").env).toMatchObject({
      OPENAI_BASE_URL: "https://openrouter.ai/api",
      OPENAI_API_KEY: "or-test-key",
    });
  });

  it.each(["claude", "codex", "opencode"] as const)(
    "does not enable %s from OAuth or direct provider keys alone",
    async (provider) => {
      vi.stubEnv("OPENROUTER_API_KEY", "");
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-from-shell");
      vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-from-shell");
      vi.stubEnv("OPENAI_API_KEY", "openai-from-shell");
      const { canRunRealProvider } = await loadConfig();

      await expect(canRunRealProvider(provider)).resolves.toBe(false);
    },
  );
});
