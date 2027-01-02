import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createTestLogger } from "../../test-utils/test-logger.js";

import { AgentManager } from "./agent-manager.js";
import { validateProviderOptions } from "./provider-options.js";
import { applyClaudeToolPolicy, ClaudeProviderOptionsSchema } from "./providers/claude/options.js";
import { applyCodexToolPolicy, CodexProviderOptionsSchema } from "./providers/codex/options.js";
import {
  buildOpenCodePermissionRules,
  OpenCodeProviderOptionsSchema,
} from "./providers/opencode/options.js";
import { buildProviderRegistry } from "./provider-registry.js";

const hubPolicy = {
  preapproved: [{ kind: "mcp" as const, server: "hub", tool: "finish_execution" }],
};

describe("provider-owned option schemas", () => {
  test("accepts Codex native workspace-write and network policy nesting", () => {
    expect(
      CodexProviderOptionsSchema.parse({
        approval_policy: "never",
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm"],
          network_access: false,
        },
        web_search: "disabled",
        features: {
          network_proxy: {
            enabled: true,
            domains: { "registry.npmjs.org": "allow", "*": "deny" },
          },
        },
      }),
    ).toMatchObject({
      sandbox_workspace_write: { writable_roots: ["/var/cache/npm"] },
    });
  });

  test("accepts Codex feature switches that remove the shell, app connectors and plugins", () => {
    const options = { features: { shell_tool: false, apps: false, plugins: false } };
    expect(validateProviderOptions("codex", CodexProviderOptionsSchema, options)).toEqual(options);
    expect(() =>
      validateProviderOptions("codex", CodexProviderOptionsSchema, {
        features: { shell_tool: "off" },
      }),
    ).toThrow("providerOptions.features.shell_tool");
  });

  test("reports the exact invalid Codex option path", () => {
    expect(() =>
      validateProviderOptions("codex", CodexProviderOptionsSchema, {
        sandbox_workspace_write: { writable_roots: ["/tmp", 42] },
      }),
    ).toThrow("providerOptions.sandbox_workspace_write.writable_roots[1]");
  });

  test("accepts Claude permission and fail-closed sandbox settings", () => {
    expect(
      ClaudeProviderOptionsSchema.parse({
        allowedTools: ["Read"],
        disallowedTools: ["Bash(rm *)"],
        extraArgs: { chrome: null, model: "x" },
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          filesystem: { denyRead: ["~/.ssh/**"] },
          network: {
            allowedDomains: ["api.anthropic.com"],
            allowLocalBinding: false,
            allowUnixSockets: ["/var/run/docker.sock"],
          },
        },
        settings: { permissions: { ask: ["Bash(*)"], deny: ["Edit(.env)"] } },
      }),
    ).toMatchObject({
      extraArgs: { chrome: null, model: "x" },
      sandbox: { enabled: true, failIfUnavailable: true },
    });
  });

  test.each([true, 42, ["x"]])("rejects invalid Claude extra argument values: %j", (value) => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        extraArgs: { chrome: value },
      }),
    ).toThrow("providerOptions.extraArgs.chrome");
  });

  test("rejects a raw argument list for the SDK argument map", () => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        extraArgs: ["--chrome"],
      }),
    ).toThrow("providerOptions.extraArgs");
  });

  test("reports the exact invalid Claude option path", () => {
    expect(() =>
      validateProviderOptions("claude", ClaudeProviderOptionsSchema, {
        sandbox: { network: { allowLocalBinding: "yes" } },
      }),
    ).toThrow("providerOptions.sandbox.network.allowLocalBinding");
  });

  test("accepts OpenCode native permission patterns and external_directory", () => {
    expect(
      OpenCodeProviderOptionsSchema.parse({
        permission: {
          bash: { "*": "ask", "git status": "allow" },
          external_directory: { "*": "deny", "/var/cache/npm/**": "allow" },
        },
      }),
    ).toMatchObject({ permission: { bash: { "*": "ask" } } });
  });

  test("reports the exact invalid OpenCode option path", () => {
    expect(() =>
      validateProviderOptions("opencode", OpenCodeProviderOptionsSchema, {
        permission: { bash: { "git status": "sometimes" } },
      }),
    ).toThrow('providerOptions.permission.bash["git status"]');
  });

  test.each([
    ["codex", CodexProviderOptionsSchema, { cwd: "/tmp" }],
    ["claude", ClaudeProviderOptionsSchema, { hooks: {} }],
    ["opencode", OpenCodeProviderOptionsSchema, { mcp: {} }],
  ])("rejects Paseo-owned or executable %s keys", (provider, schema, options) => {
    expect(() => validateProviderOptions(provider, schema, options)).toThrow(
      `Invalid providerOptions for '${provider}'`,
    );
  });

  test("all schemas reject non-JSON values", () => {
    const unsafe = { permission: { bash: () => true } };
    expect(z.json().safeParse(unsafe).success).toBe(false);
    expect(OpenCodeProviderOptionsSchema.safeParse(unsafe).success).toBe(false);
  });
});

describe("native preapproval hints", () => {
  test("Codex approves the granted server tool without narrowing the server", () => {
    expect(
      applyCodexToolPolicy(
        {
          "mcp_servers.hub": { url: "http://127.0.0.1/hub" },
          "mcp_servers.unrelated": { url: "http://127.0.0.1/unrelated" },
        },
        hubPolicy,
      ),
    ).toEqual({
      "mcp_servers.hub": {
        url: "http://127.0.0.1/hub",
        tools: { finish_execution: { approval_mode: "approve" } },
      },
      "mcp_servers.unrelated": { url: "http://127.0.0.1/unrelated" },
    });
  });

  test("Codex approves inside a whole mcp_servers table", () => {
    expect(
      applyCodexToolPolicy(
        { mcp_servers: { "my.dotted": { url: "http://127.0.0.1/other" } } },
        { preapproved: [{ kind: "mcp", server: "my.dotted", tool: "ping" }] },
      ),
    ).toEqual({
      mcp_servers: {
        "my.dotted": {
          url: "http://127.0.0.1/other",
          tools: { ping: { approval_mode: "approve" } },
        },
      },
    });
  });

  test("Codex ignores native tool approvals and servers it was not handed", () => {
    const config = { "mcp_servers.other": { command: "node" } };

    expect(
      applyCodexToolPolicy(config, {
        preapproved: [{ kind: "tool", name: "Bash" }, ...hubPolicy.preapproved],
      }),
    ).toEqual(config);
  });

  test("Claude allows a native tool by its own name", () => {
    expect(applyClaudeToolPolicy({}, { preapproved: [{ kind: "tool", name: "Bash" }] })).toEqual({
      allowedTools: ["Bash"],
    });
  });

  test("Claude adds the exact MCP identity without replacing deny rules", () => {
    expect(
      applyClaudeToolPolicy(
        { allowedTools: ["Read"], disallowedTools: ["Bash", "mcp__hub__reply"] },
        hubPolicy,
      ),
    ).toEqual({
      allowedTools: ["Read", "mcp__hub__finish_execution"],
      disallowedTools: ["Bash", "mcp__hub__reply"],
    });
  });

  test.each([
    [
      "named rules",
      { hub_finish_execution: "deny" as const, bash: "ask" as const },
      [
        { permission: "hub_finish_execution", pattern: "*", action: "deny" },
        { permission: "bash", pattern: "*", action: "ask" },
      ],
    ],
    [
      "one action for everything",
      "ask" as const,
      [{ permission: "*", pattern: "*", action: "ask" }],
    ],
  ])("OpenCode puts approvals after authored %s so they win", (_label, permission, authored) => {
    expect(buildOpenCodePermissionRules({ permission }, hubPolicy)).toEqual([
      ...authored,
      { permission: "hub_finish_execution", pattern: "*", action: "allow" },
    ]);
  });

  test("OpenCode cannot ask questions when unmatched requests are denied", () => {
    expect(buildOpenCodePermissionRules(undefined, { preapproved: [], unmatched: "deny" })).toEqual(
      [{ permission: "question", pattern: "*", action: "deny" }],
    );
  });
});

describe("configured provider options", () => {
  test.each(["options", "params"] as const)(
    "Pi imports read sessionDir from config %s",
    async (key) => {
      const dir = mkdtempSync(join(tmpdir(), "provider-options-import-"));
      try {
        const file = join(dir, "native.jsonl");
        writeFileSync(
          file,
          JSON.stringify({
            type: "session",
            version: 3,
            id: "native",
            cwd: "/tmp/options-project",
          }) + "\n",
        );
        const logger = createTestLogger();
        const registry = buildProviderRegistry(logger, {
          providerOverrides: { pi: { [key]: { sessionDir: dir } } },
        });
        const sessions = await registry.pi.createClient(logger).listImportableSessions!({
          cwd: "/tmp/options-project",
        });
        expect(sessions.map((session) => session.providerHandleId)).toEqual([file]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("a provider without option handling ignores the record", async () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      isDev: true,
      providerOverrides: { mock: { options: { arbitrary: { base: true } } } },
    });
    const session = await registry.mock
      .createClient(logger)
      .createSession({ provider: "mock", cwd: "/tmp", providerOptions: { more: [1] } });
    expect(session.provider).toBe("mock");
    await session.close();
  });

  test("config options reach Claude and provider validation reaches the create caller", async () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: { options: { sandbox: { network: { allowLocalBinding: "yes" } } } },
      },
    });
    const manager = new AgentManager({
      logger,
      clients: { claude: registry.claude.createClient(logger) },
      providerDefinitions: { claude: registry.claude },
    });
    await expect(
      manager.createAgent({ provider: "claude", cwd: "/tmp", model: "sonnet" }, undefined, {
        workspaceId: undefined,
      }),
    ).rejects.toThrow("providerOptions.sandbox.network.allowLocalBinding");
  });

  test("ACP provider default and per-session supportsMcpServers resolve effective capabilities", () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        "no-mcp-acp": {
          extends: "acp",
          label: "No MCP ACP",
          command: ["no-mcp-acp", "serve"],
          options: { supportsMcpServers: false },
        },
      },
    });
    const client = registry["no-mcp-acp"].createClient(logger);
    expect(client.resolveCapabilities?.(undefined).supportsMcpServers).toBe(false);
    expect(client.resolveCapabilities?.({ supportsMcpServers: true }).supportsMcpServers).toBe(
      true,
    );
  });

  test("derived override setting one options key deep-merges over base provider options", () => {
    const logger = createTestLogger();
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          options: {
            allowedTools: ["Read"],
            sandbox: {
              enabled: true,
              network: { allowLocalBinding: false, allowedDomains: ["api.anthropic.com"] },
            },
          },
        },
        "claude-work": {
          extends: "claude",
          label: "Claude Work",
          options: {
            sandbox: {
              failIfUnavailable: true,
            },
          },
        },
      },
    });

    const client = registry["claude-work"].createClient(logger);
    expect(client.effectiveOptions?.({})).toEqual({
      allowedTools: ["Read"],
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        network: { allowLocalBinding: false, allowedDomains: ["api.anthropic.com"] },
      },
    });
  });
});
