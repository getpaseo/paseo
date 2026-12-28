import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { cleanupLegacyTerminalAgentHooks } from "./cleanup-legacy-hooks.js";

const LEGACY_OPENCODE_V1 = [
  "const STATUS_EVENTS = {",
  '  busy: "session.status.busy",',
  '  retry: "session.status.retry",',
  '  idle: "session.status.idle",',
  "};",
  "",
  "function paseoEventFor(event) {",
  '  if (event?.type === "permission.asked") return "permission.asked";',
  '  if (event?.type === "permission.replied") return "permission.replied";',
  '  if (event?.type !== "session.status") return null;',
  "  return STATUS_EVENTS[event?.properties?.status?.type] ?? null;",
  "}",
  "",
  "function runPaseoHook(event) {",
  "  if (!process.env.PASEO_TERMINAL_ID) return;",
  "  try {",
  '    const child = Bun.spawn(["paseo", "hooks", "opencode", event], {',
  '      stdin: "ignore",',
  '      stdout: "ignore",',
  '      stderr: "ignore",',
  "    });",
  "    void child.exited.catch(() => {});",
  "  } catch {}",
  "}",
  "",
  "export default async () => ({",
  "  event: async ({ event }) => {",
  "    const paseoEvent = paseoEventFor(event);",
  "    if (paseoEvent) runPaseoHook(paseoEvent);",
  "  },",
  "});",
  "",
].join("\n");

const LEGACY_OPENCODE_V2 = [
  "const V1_STATUS_EVENTS = {",
  '  busy: "session.status.busy",',
  '  retry: "session.status.retry",',
  '  idle: "session.status.idle",',
  "};",
  "",
  "const V2_EVENTS = {",
  '  "session.execution.started": "session.status.busy",',
  '  "session.execution.succeeded": "session.status.idle",',
  '  "session.execution.failed": "session.status.idle",',
  '  "session.execution.interrupted": "session.status.idle",',
  '  "permission.asked": "permission.asked",',
  '  "permission.replied": "permission.replied",',
  "};",
  "",
  "function paseoEventForV1(event) {",
  "  const type = event.type;",
  '  if (type === "permission.asked") return "permission.asked";',
  '  if (type === "permission.replied") return "permission.replied";',
  '  if (type !== "session.status") return null;',
  "  return V1_STATUS_EVENTS[event.properties.status.type] ?? null;",
  "}",
  "",
  "let pendingHook = Promise.resolve();",
  "",
  "function runPaseoHook(event) {",
  "  if (!process.env.PASEO_TERMINAL_ID) return;",
  "  pendingHook = pendingHook.then(async () => {",
  "    try {",
  '      const child = Bun.spawn(["paseo", "hooks", "opencode", event], {',
  '        stdin: "ignore",',
  '        stdout: "ignore",',
  '        stderr: "ignore",',
  "      });",
  "      await child.exited;",
  "    } catch {}",
  "  });",
  "  return pendingHook;",
  "}",
  "",
  "export default {",
  '  id: "paseo-terminal-activity",',
  "  server() {",
  "    return {",
  "      event: async ({ event }) => {",
  "        const paseoEvent = paseoEventForV1(event);",
  "        if (paseoEvent) await runPaseoHook(paseoEvent);",
  "      },",
  "    };",
  "  },",
  "  setup(ctx) {",
  "    const controller = new AbortController();",
  "    void (async () => {",
  "      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {",
  "        const paseoEvent = V2_EVENTS[event.type];",
  "        if (paseoEvent) await runPaseoHook(paseoEvent);",
  "      }",
  "    })().catch(() => {});",
  "    return () => controller.abort();",
  "  },",
  "};",
  "",
].join("\n");

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
}

describe("cleanupLegacyTerminalAgentHooks", () => {
  it("strips Paseo hooks from Claude and Codex while preserving user hooks and unrelated settings", async () => {
    const homeDir = await createTempDir("paseo-cleanup-home-");
    const claudePath = path.join(homeDir, ".claude", "settings.json");
    const codexPath = path.join(homeDir, ".codex", "hooks.json");

    writeJson(claudePath, {
      model: "claude-sonnet-4",
      hooks: {
        UserPromptSubmit: [
          {
            matcher: "",
            hooks: [
              { type: "command", command: "echo user-hook" },
              {
                type: "command",
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks claude UserPromptSubmit; fi',
                timeout: 10,
              },
            ],
          },
        ],
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command:
                  '[ -n "$PASEO_TERMINAL_ID" ] && "${PASEO_HOOK_CLI:-paseo}" hooks claude Stop',
                timeout: 10,
              },
            ],
          },
        ],
        CustomEvent: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "echo keep-me" }],
          },
        ],
      },
    });

    writeJson(codexPath, {
      extra: true,
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks codex Stop; fi',
                commandWindows:
                  'if defined PASEO_TERMINAL_ID (if defined PASEO_HOOK_CLI ("%PASEO_HOOK_CLI%" hooks codex Stop) else (paseo hooks codex Stop)) else (exit /b 0)',
                timeout: 10,
              },
            ],
          },
          {
            matcher: "shell",
            hooks: [{ type: "command", command: "echo user-codex-hook" }],
          },
        ],
        PermissionRequest: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command_windows:
                  'if defined PASEO_TERMINAL_ID (if defined PASEO_HOOK_CLI ("%PASEO_HOOK_CLI%" hooks codex PermissionRequest) else (paseo hooks codex PermissionRequest))',
              },
            ],
          },
        ],
      },
    });

    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });

    expect(readJson(claudePath)).toEqual({
      model: "claude-sonnet-4",
      hooks: {
        UserPromptSubmit: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "echo user-hook" }],
          },
        ],
        CustomEvent: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "echo keep-me" }],
          },
        ],
      },
    });
    expect(readJson(codexPath)).toEqual({
      extra: true,
      hooks: {
        Stop: [
          {
            matcher: "shell",
            hooks: [{ type: "command", command: "echo user-codex-hook" }],
          },
        ],
      },
    });
  });

  it("preserves user hooks whose commands only resemble Paseo hook strings", async () => {
    const homeDir = await createTempDir("paseo-cleanup-nearmatch-");
    const claudePath = path.join(homeDir, ".claude", "settings.json");
    const codexPath = path.join(homeDir, ".codex", "hooks.json");

    const claudeConfig = {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "myhooks claude Stop" }] },
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command:
                  'echo before && if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks claude Stop; fi',
              },
            ],
          },
        ],
      },
    };
    const codexConfig = {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: "myhooks codex Stop" }] },
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks codex Stop; fi',
                commandWindows: "notify-me.exe",
              },
            ],
          },
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command: "echo custom-posix",
                commandWindows:
                  'if defined PASEO_TERMINAL_ID (if defined PASEO_HOOK_CLI ("%PASEO_HOOK_CLI%" hooks codex Stop) else (paseo hooks codex Stop)) else (exit /b 0)',
              },
            ],
          },
        ],
      },
    };
    writeJson(claudePath, claudeConfig);
    writeJson(codexPath, codexConfig);
    const originalClaudeRaw = readFileSync(claudePath, "utf8");
    const originalCodexRaw = readFileSync(codexPath, "utf8");

    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });

    expect(readFileSync(claudePath, "utf8")).toBe(originalClaudeRaw);
    expect(readFileSync(codexPath, "utf8")).toBe(originalCodexRaw);
  });

  it("removes the hooks object when Paseo entries were the only hooks present", async () => {
    const homeDir = await createTempDir("paseo-cleanup-empty-");
    const claudePath = path.join(homeDir, ".claude", "settings.json");

    writeJson(claudePath, {
      theme: "dark",
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                type: "command",
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks claude Stop; fi',
              },
            ],
          },
        ],
      },
    });

    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });

    expect(readJson(claudePath)).toEqual({ theme: "dark" });
  });

  it("removes both historical Paseo OpenCode plugin templates while leaving custom plugins intact", async () => {
    const homeDir = await createTempDir("paseo-cleanup-opencode-");
    const pluginPath = path.join(
      homeDir,
      ".config",
      "opencode",
      "plugins",
      "paseo-terminal-activity.js",
    );
    mkdirSync(path.dirname(pluginPath), { recursive: true });

    writeFileSync(pluginPath, LEGACY_OPENCODE_V1, "utf8");
    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });
    expect(existsSync(pluginPath)).toBe(false);

    writeFileSync(pluginPath, LEGACY_OPENCODE_V2.replaceAll("\n", "\r\n"), "utf8");
    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });
    expect(existsSync(pluginPath)).toBe(false);

    const customMentioningPaseo =
      '// Inspired by paseo hooks opencode\n// Bun.spawn(["paseo", "hooks", "opencode", event])\nexport default { id: "custom-user-plugin" };\n';
    writeFileSync(pluginPath, customMentioningPaseo, "utf8");
    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });
    expect(readFileSync(pluginPath, "utf8")).toBe(customMentioningPaseo);
  });

  it("respects CLAUDE_CONFIG_DIR, CODEX_HOME, OPENCODE_CONFIG_DIR, and XDG_CONFIG_HOME overrides", async () => {
    const homeDir = await createTempDir("paseo-cleanup-overrides-home-");
    const claudeDir = await createTempDir("paseo-cleanup-claude-");
    const codexDir = await createTempDir("paseo-cleanup-codex-");
    const opencodeDir = await createTempDir("paseo-cleanup-opencode-");
    const xdgConfigHome = await createTempDir("paseo-cleanup-xdg-");

    const claudePath = path.join(claudeDir, "settings.json");
    const codexPath = path.join(codexDir, "hooks.json");
    const opencodePath = path.join(opencodeDir, "plugins", "paseo-terminal-activity.js");
    writeJson(claudePath, {
      theme: "light",
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks claude Stop; fi',
              },
            ],
          },
        ],
      },
    });
    writeJson(codexPath, {
      keep: true,
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [
              {
                command:
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks codex Stop; fi',
              },
            ],
          },
        ],
      },
    });
    mkdirSync(path.dirname(opencodePath), { recursive: true });
    writeFileSync(opencodePath, LEGACY_OPENCODE_V2, "utf8");

    await cleanupLegacyTerminalAgentHooks({
      homeDir,
      env: {
        CLAUDE_CONFIG_DIR: claudeDir,
        CODEX_HOME: codexDir,
        OPENCODE_CONFIG_DIR: opencodeDir,
        XDG_CONFIG_HOME: xdgConfigHome,
      },
    });
    expect(readJson(claudePath)).toEqual({ theme: "light" });
    expect(readJson(codexPath)).toEqual({ keep: true });
    expect(existsSync(opencodePath)).toBe(false);

    const xdgPluginPath = path.join(
      xdgConfigHome,
      "opencode",
      "plugins",
      "paseo-terminal-activity.js",
    );
    mkdirSync(path.dirname(xdgPluginPath), { recursive: true });
    writeFileSync(xdgPluginPath, LEGACY_OPENCODE_V1, "utf8");

    await cleanupLegacyTerminalAgentHooks({
      homeDir,
      env: { XDG_CONFIG_HOME: xdgConfigHome },
    });
    expect(existsSync(xdgPluginPath)).toBe(false);
  });

  it("handles missing files, files without Paseo hooks, and malformed JSON without throwing", async () => {
    const homeDir = await createTempDir("paseo-cleanup-malformed-");
    const claudePath = path.join(homeDir, ".claude", "settings.json");
    const codexPath = path.join(homeDir, ".codex", "hooks.json");
    mkdirSync(path.dirname(claudePath), { recursive: true });
    mkdirSync(path.dirname(codexPath), { recursive: true });
    writeFileSync(claudePath, "{ not valid json", "utf8");
    const untouchedCodex = '{"hooks":{"Stop":[{"matcher":"","hooks":[{"command":"echo hi"}]}]}}\n';
    writeFileSync(codexPath, untouchedCodex, "utf8");

    const warn = vi.fn();
    await cleanupLegacyTerminalAgentHooks({ homeDir, env: {}, logger: { warn } });

    expect(readFileSync(claudePath, "utf8")).toBe("{ not valid json");
    expect(readFileSync(codexPath, "utf8")).toBe(untouchedCodex);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", configPath: claudePath }),
      expect.any(String),
    );
  });
});
