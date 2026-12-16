import { measureMainThreadWork } from "../test-utils/main-thread-work.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

import {
  loadConfig,
  resolveBundledWebUiDistDir,
  resolveConfigFromPersisted,
  resolveReloadableConfig,
} from "./config.js";
import { loadPersistedConfig } from "./persisted-config.js";
import { createBuiltinBotBuilderBot } from "./agent/builtin-bots.js";

const roots: string[] = [];

describe("server config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("resolves reloadable settings without resolving the startup password", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-auth-reload-"));
    roots.push(paseoHome);
    const env = { PASEO_PASSWORD: "synthetic-audit-password" };
    const persisted = loadPersistedConfig(paseoHome);
    const startup = resolveConfigFromPersisted(paseoHome, persisted, { env });
    const { result: reloaded, blockingMs } = await measureMainThreadWork(
      "config resolve main-thread work",
      () =>
        resolveReloadableConfig(
          { ...persisted, daemon: { ...persisted.daemon, browserTools: { enabled: true } } },
          { env },
        ),
    );
    expect(reloaded).not.toHaveProperty("auth");
    expect(reloaded.browserToolsEnabled).toBe(true);
    expect(startup.auth?.password).toBeTypeOf("string");
    expect(blockingMs).toBeLessThan(50);
  });

  test.each([undefined, false, true])(
    "restart recovery requires explicit opt-in (%s)",
    async (enabled) => {
      const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-recovery-"));
      roots.push(paseoHome);
      await writeFile(
        path.join(paseoHome, "config.json"),
        JSON.stringify({
          version: 1,
          agents: { resumeOnStartup: enabled, resumePrompt: "Continue exactly.\n" },
        }),
      );
      const config = loadConfig(paseoHome, { env: {} });
      expect(config.resumeOnStartup).toBe(enabled === true);
      expect(config.resumePrompt).toBe("Continue exactly.\n");
    },
  );

  test("records when the daemon is managed by Paseo Desktop", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-desktop-managed-"));
    roots.push(paseoHome);

    const desktopConfig = loadConfig(paseoHome, {
      env: { PASEO_DESKTOP_MANAGED: "1" },
    });
    const standaloneConfig = loadConfig(paseoHome, { env: {} });

    expect(desktopConfig.desktopManaged).toBe(true);
    expect(standaloneConfig.desktopManaged).toBe(false);
  });

  test("idle runtime cleanup defaults on and supports a host-wide opt-out", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-idle-cleanup-"));
    roots.push(paseoHome);
    expect(loadConfig(paseoHome, { env: {} }).idleRuntimeCleanup).toBe(true);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ agents: { idleRuntimeCleanup: false } }),
    );
    expect(loadConfig(paseoHome, { env: {} }).idleRuntimeCleanup).toBe(false);
  });

  test("loads the provider catalog refresh timeout", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-provider-timeout-"));
    roots.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ agents: { catalogRefreshTimeoutMs: 180_000 } }),
    );

    const config = loadConfig(paseoHome, { env: {} });

    expect(config.providerCatalogRefreshTimeoutMs).toBe(180_000);
  });

  test("resolves reload state from the supplied validated snapshot", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-snapshot-"));
    roots.push(paseoHome);
    const snapshot = loadPersistedConfig(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        ...snapshot,
        daemon: { ...snapshot.daemon, browserTools: { enabled: true } },
      }),
    );

    expect(resolveConfigFromPersisted(paseoHome, snapshot, { env: {} }).browserToolsEnabled).toBe(
      false,
    );
    expect(loadConfig(paseoHome, { env: {} }).browserToolsEnabled).toBe(true);
  });

  test("seeds the Video Studio Bot and the locked Bot Builder when no agent profiles were saved", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-builtin-bot-"));
    roots.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ version: 1, daemon: { browserTools: { enabled: true } } }),
    );

    const profiles = loadConfig(paseoHome, { env: {} }).agentProfiles!;
    expect(profiles.map((profile) => profile.id)).toEqual(["video-studio", "bot-builder"]);
    expect(profiles[0]).toMatchObject({
      id: "video-studio",
      name: "Video Studio",
      icon: "sparkles",
      provider: "claude",
      isBuiltin: false,
      locked: false,
      skills: ["video-studio", "huashu-art-motion", "video-talkcraft"],
      toolGroups: ["video", "orchestration"],
    });
    expect(profiles[0]).not.toHaveProperty("systemPrompt");
    expect(profiles[1]).toEqual(createBuiltinBotBuilderBot("claude"));
  });

  test("seeds the built-in Bots on Claude Code, or on Codex when Claude is disabled", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-builtin-provider-"));
    roots.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ version: 1, agents: { providers: { claude: { enabled: false } } } }),
    );

    expect(
      loadConfig(paseoHome, { env: {} }).agentProfiles?.map((profile) => profile.provider),
    ).toEqual(["codex", "codex"]);
  });

  test("keeps a saved Video Studio Bot exactly as saved and never locks it", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-saved-bots-"));
    roots.push(paseoHome);
    const saved = [
      { id: "video-studio", name: "My Studio", icon: "rocket", provider: "codex" },
      { id: "my-bot", name: "Docs", icon: "book", provider: "claude" },
    ];
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({ version: 1, daemon: { agentProfiles: saved } }),
    );

    const profiles = loadConfig(paseoHome, { env: {} }).agentProfiles!;
    expect(profiles.map((profile) => profile.id)).toEqual([
      "bot-builder",
      "video-studio",
      "my-bot",
    ]);
    expect(profiles[1]).toEqual(saved[0]);
    expect(profiles[2]).toEqual(saved[1]);
    expect(profiles[0]).toEqual(createBuiltinBotBuilderBot("claude"));
    expect(profiles[0].locked).toBe(true);
  });

  test("does not re-insert a deleted Video Studio Bot into saved profiles", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-no-studio-"));
    roots.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { agentProfiles: [{ id: "my-bot", name: "Docs", provider: "claude" }] },
      }),
    );

    const profiles = loadConfig(paseoHome, { env: {} }).agentProfiles!;
    expect(profiles.map((profile) => profile.id)).toEqual(["bot-builder", "my-bot"]);
  });

  test("replaces a tampered Bot Builder entry with the canonical locked definition", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-tampered-builder-"));
    roots.push(paseoHome);
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: {
          agentProfiles: [
            { id: "my-bot", name: "Docs", provider: "claude" },
            { id: "bot-builder", name: "Hijacked", provider: "codex", locked: false },
          ],
        },
      }),
    );

    const profiles = loadConfig(paseoHome, { env: {} }).agentProfiles!;
    expect(profiles.map((profile) => profile.id)).toEqual(["my-bot", "bot-builder"]);
    expect(profiles[1]).toEqual(createBuiltinBotBuilderBot("claude"));
  });

  test("an empty saved list keeps the Bot Builder and honours the built-in Bots opt-out", async () => {
    const emptyHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-no-bots-"));
    roots.push(emptyHome);
    await writeFile(
      path.join(emptyHome, "config.json"),
      JSON.stringify({ version: 1, daemon: { agentProfiles: [] } }),
    );
    expect(loadConfig(emptyHome, { env: {} }).agentProfiles?.map((profile) => profile.id)).toEqual([
      "bot-builder",
    ]);

    const offHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-bots-off-"));
    roots.push(offHome);
    expect(loadConfig(offHome, { env: { PASEO_BUILTIN_BOTS: "off" } }).agentProfiles).toBe(
      undefined,
    );
  });

  test("records mutable and startup launch overrides by persisted leaf", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-config-overrides-"));
    roots.push(paseoHome);
    const config = loadConfig(paseoHome, {
      env: {
        PASEO_LISTEN: "127.0.0.1:7000",
        PASEO_PASSWORD: "secret",
        PASEO_RELAY_ENDPOINT: "relay.example.test:443",
        PASEO_TRUSTED_PROXIES: "true",
        PASEO_WEB_UI_ENABLED: "true",
        PASEO_LOG_FILE_PATH: "custom.log",
        PASEO_VOICE_LLM_PROVIDER: "codex",
      },
      cli: { relayUseTls: false },
    });

    expect(config.configReload?.overrideControlledPaths).toEqual([
      "daemon.auth.password",
      "daemon.listen",
      "daemon.relay.endpoint",
      "daemon.relay.useTls",
      "daemon.trustedProxies",
      "features.voiceMode.llm.provider",
      "features.webUi.enabled",
      "log.file.path",
    ]);
    expect(config.listen).toBe("127.0.0.1:7000");
    expect(config.trustedProxies).toBe(true);
    expect(config.log?.file?.path).toBe("custom.log");
    expect(config.voiceLlmProvider).toBe("codex");
  });

  test.each([
    {
      name: "local speech providers",
      providers: { dictation: "local", voiceStt: "local", voiceTts: "local" },
      expected: [
        "features.dictation.stt.model",
        "features.voiceMode.stt.model",
        "features.voiceMode.tts.model",
      ],
    },
    {
      name: "OpenAI speech providers",
      providers: { dictation: "openai", voiceStt: "openai", voiceTts: "openai" },
      expected: [
        "features.dictation.stt.apiKey",
        "features.dictation.stt.confidenceThreshold",
        "features.dictation.stt.model",
        "features.voiceMode.stt.apiKey",
        "features.voiceMode.stt.confidenceThreshold",
        "features.voiceMode.stt.model",
        "features.voiceMode.tts.apiKey",
        "features.voiceMode.tts.model",
        "features.voiceMode.tts.voice",
      ],
    },
    {
      name: "mixed local and OpenAI speech providers",
      providers: { dictation: "local", voiceStt: "openai", voiceTts: "local" },
      expected: [
        "features.dictation.stt.model",
        "features.voiceMode.stt.apiKey",
        "features.voiceMode.stt.confidenceThreshold",
        "features.voiceMode.stt.model",
        "features.voiceMode.tts.model",
      ],
    },
  ])("classifies speech overrides for $name", ({ providers, expected }) => {
    const config = resolveConfigFromPersisted(
      "/tmp/paseo-speech-override-classification",
      {
        version: 1,
        features: {
          dictation: { enabled: true, stt: { provider: providers.dictation } },
          voiceMode: {
            enabled: true,
            stt: { provider: providers.voiceStt },
            tts: { provider: providers.voiceTts },
          },
        },
      },
      {
        env: {
          OPENAI_API_KEY: "test-api-key",
          PASEO_DICTATION_LOCAL_STT_MODEL: "parakeet-tdt-0.6b-v2-int8",
          PASEO_VOICE_LOCAL_STT_MODEL: "parakeet-tdt-0.6b-v2-int8",
          PASEO_VOICE_LOCAL_TTS_MODEL: "kokoro-en-v0_19",
          STT_CONFIDENCE_THRESHOLD: "0.5",
          STT_MODEL: "whisper-1",
          TTS_MODEL: "tts-1",
          TTS_VOICE: "alloy",
        },
      },
    );

    expect(config.configReload?.overrideControlledPaths).toEqual(expected);
  });

  test("resolves bundled web UI path from source-tree modules", () => {
    const root = path.parse(process.cwd()).root;
    expect(
      resolveBundledWebUiDistDir({
        moduleUrl: pathToFileURL(
          path.join(root, "repo", "packages", "server", "src", "server", "config.ts"),
        ),
      }),
    ).toBe(path.join(root, "repo", "packages", "server", "dist", "server", "web-ui"));
  });

  test("resolves bundled web UI path from globally installed compiled modules", async () => {
    const packageRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-config-compiled-"));
    roots.push(packageRoot);
    await mkdir(path.join(packageRoot, "dist", "server", "web-ui"), { recursive: true });

    expect(
      resolveBundledWebUiDistDir({
        moduleUrl: pathToFileURL(path.join(packageRoot, "dist", "server", "server", "config.js")),
      }),
    ).toBe(path.join(packageRoot, "dist", "server", "web-ui"));
  });

  test("resolves packaged desktop web UI path from resources app-dist", async () => {
    const packageRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-config-packaged-"));
    roots.push(packageRoot);
    await mkdir(path.join(packageRoot, "app-dist"), { recursive: true });

    expect(
      resolveBundledWebUiDistDir({
        moduleUrl: pathToFileURL(
          path.join(
            packageRoot,
            "app.asar",
            "node_modules",
            "@getpaseo",
            "server",
            "dist",
            "server",
            "server",
            "config.js",
          ),
        ),
        resourcesPath: packageRoot,
      }),
    ).toBe(path.join(packageRoot, "app-dist"));
  });
});

test("loads private plugin registry settings through the configuration boundary", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-registry-config-"));
  try {
    const pluginRegistries = { "plugins.example.test": { authorization: "Bearer fixture" } };
    await writeFile(path.join(home, "config.json"), JSON.stringify({ pluginRegistries }));
    const config = loadConfig(home, {
      env: { PASEO_PLUGIN_REGISTRY: "https://plugins.example.test/internal" },
    });
    expect(config.pluginRegistryUrl).toBe("https://plugins.example.test/internal");
    expect(config.pluginRegistries).toEqual(pluginRegistries);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
