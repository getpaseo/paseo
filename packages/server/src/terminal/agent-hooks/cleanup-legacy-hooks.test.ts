import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { cleanupLegacyTerminalAgentHooks } from "./cleanup-legacy-hooks.js";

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
                  'if [ -n "$PASEO_TERMINAL_ID" ]; then "${PASEO_HOOK_CLI:-paseo}" hooks claude Stop; fi',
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
                command_windows: "paseo hooks codex PermissionRequest",
              },
            ],
          },
        ],
      },
    });

    const result = await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });

    expect(result.removedConfigEntries).toEqual([claudePath, codexPath]);
    expect(result.removedPluginFiles).toEqual([]);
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

  it("removes the hooks object when Paseo entries were the only hooks present", async () => {
    const homeDir = await createTempDir("paseo-cleanup-empty-");
    const claudePath = path.join(homeDir, ".claude", "settings.json");

    writeJson(claudePath, {
      theme: "dark",
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [{ type: "command", command: "paseo hooks claude Stop" }],
          },
        ],
      },
    });

    const result = await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });

    expect(result.removedConfigEntries).toEqual([claudePath]);
    expect(readJson(claudePath)).toEqual({ theme: "dark" });
  });

  it("removes Paseo's OpenCode plugin while leaving custom plugin files intact", async () => {
    const homeDir = await createTempDir("paseo-cleanup-opencode-");
    const pluginPath = path.join(
      homeDir,
      ".config",
      "opencode",
      "plugins",
      "paseo-terminal-activity.js",
    );
    mkdirSync(path.dirname(pluginPath), { recursive: true });
    writeFileSync(
      pluginPath,
      'export default { id: "paseo-terminal-activity", run() { Bun.spawn(["paseo", "hooks", "opencode", "session.status.busy"]); } };\n',
      "utf8",
    );

    const removed = await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });
    expect(removed.removedPluginFiles).toEqual([pluginPath]);
    expect(existsSync(pluginPath)).toBe(false);

    const customContent = "export default { id: 'custom-user-plugin' };\n";
    writeFileSync(pluginPath, customContent, "utf8");
    const kept = await cleanupLegacyTerminalAgentHooks({ homeDir, env: {} });
    expect(kept.removedPluginFiles).toEqual([]);
    expect(readFileSync(pluginPath, "utf8")).toBe(customContent);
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
      hooks: { Stop: [{ matcher: "", hooks: [{ command: "paseo hooks claude Stop" }] }] },
    });
    writeJson(codexPath, {
      hooks: { Stop: [{ matcher: "", hooks: [{ command: "paseo hooks codex Stop" }] }] },
    });
    mkdirSync(path.dirname(opencodePath), { recursive: true });
    writeFileSync(opencodePath, 'Bun.spawn(["paseo", "hooks", "opencode", "idle"])', "utf8");

    const result = await cleanupLegacyTerminalAgentHooks({
      homeDir,
      env: {
        CLAUDE_CONFIG_DIR: claudeDir,
        CODEX_HOME: codexDir,
        OPENCODE_CONFIG_DIR: opencodeDir,
        XDG_CONFIG_HOME: xdgConfigHome,
      },
    });
    expect(result.removedConfigEntries).toEqual([claudePath, codexPath]);
    expect(result.removedPluginFiles).toEqual([opencodePath]);

    const xdgPluginPath = path.join(
      xdgConfigHome,
      "opencode",
      "plugins",
      "paseo-terminal-activity.js",
    );
    mkdirSync(path.dirname(xdgPluginPath), { recursive: true });
    writeFileSync(xdgPluginPath, 'Bun.spawn(["paseo", "hooks", "opencode", "idle"])', "utf8");

    const xdgResult = await cleanupLegacyTerminalAgentHooks({
      homeDir,
      env: { XDG_CONFIG_HOME: xdgConfigHome },
    });
    expect(xdgResult.removedPluginFiles).toEqual([xdgPluginPath]);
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
    const result = await cleanupLegacyTerminalAgentHooks({ homeDir, env: {}, logger: { warn } });

    expect(result.removedConfigEntries).toEqual([]);
    expect(result.removedPluginFiles).toEqual([]);
    expect(readFileSync(claudePath, "utf8")).toBe("{ not valid json");
    expect(readFileSync(codexPath, "utf8")).toBe(untouchedCodex);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "claude", configPath: claudePath }),
      expect.any(String),
    );
  });
});
