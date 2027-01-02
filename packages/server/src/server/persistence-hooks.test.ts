import { describe, expect, test } from "vitest";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import {
  buildConfigOverrides,
  buildSessionConfig,
  resolveStoredAgentUpdatedAt,
  toAgentPersistenceHandle,
  withStoredClaudePersistenceMetadata,
} from "./persistence-hooks.js";

function createRecord(overrides?: Partial<StoredAgentRecord>): StoredAgentRecord {
  const now = new Date().toISOString();
  return {
    id: "agent-record",
    provider: "claude",
    cwd: "/tmp/project",
    createdAt: now,
    updatedAt: now,
    title: null,
    lastStatus: "idle",
    lastModeId: "plan",
    config: { modeId: "plan", model: "claude-3.5-sonnet" },
    persistence: {
      provider: "claude",
      sessionId: "session-123",
    },
    ...overrides,
  };
}

describe("persistence hooks", () => {
  test.each([
    ["bad", "also bad", "bad"],
    ["bad", "2026-01-01", "2026-01-01"],
    ["2026-01-01", "bad", "2026-01-01"],
    ["2026-01-01", "2026-01-01T00:00:00Z", "2026-01-01"],
    ["2026-01-01", "2026-01-02", "2026-01-02"],
  ])("resolves stored update %s and activity %s to %s", (updatedAt, lastActivityAt, expected) => {
    expect(resolveStoredAgentUpdatedAt(createRecord({ updatedAt, lastActivityAt }))).toBe(expected);
  });

  test("buildConfigOverrides prefers the last live mode over the creation-time mode", () => {
    const record = createRecord({
      lastModeId: "bypass",
      config: { modeId: "acceptEdits" },
    });

    expect(buildConfigOverrides(record).modeId).toBe("bypass");
  });

  test("buildConfigOverrides falls back to the configured mode when no live mode was recorded", () => {
    const record = createRecord({
      lastModeId: null,
      config: { modeId: "acceptEdits" },
    });

    expect(buildConfigOverrides(record).modeId).toBe("acceptEdits");
  });

  test("buildConfigOverrides preserves the complete private launch config", () => {
    const record = createRecord({
      title: "Voice agent (current)",
      lastModeId: "default",
      config: {
        modeId: "default",
        model: "gpt-5.4-mini",
        thinkingOptionId: "minimal",
        providerOptions: {
          sandbox_mode: "workspace-write",
          sandbox_workspace_write: { writable_roots: ["/tmp/shared"] },
        },
        toolPolicy: {
          preapproved: [{ kind: "mcp", server: "paseo", tool: "report_status" }],
        },
        systemPrompt: "Use speak first.",
        mcpServers: {
          paseo: {
            type: "stdio",
            command: "node",
            args: ["/tmp/bridge.mjs", "--socket", "/tmp/agent.sock"],
          },
        },
      },
    });

    expect(buildConfigOverrides(record)).toMatchObject({
      cwd: "/tmp/project",
      modeId: "default",
      model: "gpt-5.4-mini",
      thinkingOptionId: "minimal",
      providerOptions: {
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: { writable_roots: ["/tmp/shared"] },
      },
      toolPolicy: {
        preapproved: [{ kind: "mcp", server: "paseo", tool: "report_status" }],
      },
      systemPrompt: "Use speak first.",
      mcpServers: {
        paseo: {
          type: "stdio",
          command: "node",
          args: ["/tmp/bridge.mjs", "--socket", "/tmp/agent.sock"],
        },
      },
    });
  });

  test("buildSessionConfig keeps an omitted mode omitted on resume", () => {
    const record = createRecord({
      provider: "codex",
      title: "Renamed title",
      lastModeId: null,
      config: {
        model: "gpt-5.4-mini",
        systemPrompt: "Confirm and speak first.",
        mcpServers: {
          paseo: {
            type: "stdio",
            command: "node",
            args: ["/tmp/bridge.mjs", "--socket", "/tmp/agent.sock"],
          },
        },
      },
    });

    expect(buildSessionConfig(record)).toMatchObject({
      provider: "codex",
      cwd: "/tmp/project",
      modeId: undefined,
      model: "gpt-5.4-mini",
      systemPrompt: "Confirm and speak first.",
      mcpServers: {
        paseo: {
          type: "stdio",
          command: "node",
          args: ["/tmp/bridge.mjs", "--socket", "/tmp/agent.sock"],
        },
      },
    });
  });

  test("buildConfigOverrides drops persisted internal paseo MCP server", () => {
    const record = createRecord({
      config: {
        modeId: "default",
        model: "gpt-5.4-mini",
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
          },
          custom: {
            type: "stdio",
            command: "custom-mcp",
          },
        },
      },
    });

    expect(buildConfigOverrides(record).mcpServers).toEqual({
      custom: {
        type: "stdio",
        command: "custom-mcp",
      },
    });
  });

  test("buildConfigOverrides preserves user-provided paseo MCP server", () => {
    const record = createRecord({
      config: {
        modeId: "default",
        model: "gpt-5.4-mini",
        mcpServers: {
          paseo: {
            type: "http",
            url: "https://example.com/custom-paseo",
          },
        },
      },
    });

    expect(buildConfigOverrides(record).mcpServers).toEqual({
      paseo: {
        type: "http",
        url: "https://example.com/custom-paseo",
      },
    });
  });

  test("buildSessionConfig accepts providers from the canonical manifest", () => {
    const record = createRecord({
      provider: "claude",
      persistence: {
        provider: "claude",
        sessionId: "session-123",
      },
      config: {},
    });

    expect(buildSessionConfig(record)).toMatchObject({
      provider: "claude",
      cwd: "/tmp/project",
    });
  });

  test("buildSessionConfig skips records whose provider is missing from the registry", () => {
    const record = createRecord({
      id: "agent-missing-provider",
      provider: "zai",
    });

    expect(
      buildSessionConfig(record, {
        validProviders: ["claude", "codex"],
      }),
    ).toBeNull();
  });

  test("toAgentPersistenceHandle rejects handles for unavailable providers", () => {
    const handle = toAgentPersistenceHandle(["claude", "codex"], {
      provider: "gemini",
      sessionId: "session-123",
    });

    expect(handle).toBeNull();
  });

  test("withStoredClaudePersistenceMetadata takes server-owned metadata only from the same Claude session", () => {
    const receipt = { sessionId: "session-123", appendHash: "a".repeat(64) };
    const resolvedModel = { configured: "sonnet", resolved: "claude-sonnet-5-6" };
    const stored = { provider: "claude", sessionId: "session-123", metadata: { cwd: "/tmp" } };
    const withMetadata = {
      ...stored,
      metadata: { claudePromptSnapshot: receipt, claudeResolvedModel: resolvedModel },
    };
    const handle = { provider: "claude", sessionId: "session-123", metadata: { cwd: "/tmp" } };

    expect(withStoredClaudePersistenceMetadata(handle, withMetadata)).toEqual({
      ...handle,
      metadata: { cwd: "/tmp", claudePromptSnapshot: receipt, claudeResolvedModel: resolvedModel },
    });
    expect(withStoredClaudePersistenceMetadata(handle, stored)).toBe(handle);
    expect(withStoredClaudePersistenceMetadata(handle, null)).toBe(handle);
    expect(
      withStoredClaudePersistenceMetadata(handle, { ...withMetadata, sessionId: "other-session" }),
    ).toBe(handle);
    expect(
      withStoredClaudePersistenceMetadata(handle, { ...withMetadata, provider: "codex" }),
    ).toBe(handle);
  });

  test("withStoredClaudePersistenceMetadata restores metadata for a provider that extends Claude", () => {
    const receipt = { sessionId: "session-123", appendHash: "a".repeat(64) };
    const resolvedModel = { configured: "sonnet", resolved: "claude-sonnet-5-6" };
    const handle = { provider: "claude-pro", sessionId: "session-123", metadata: { cwd: "/tmp" } };

    expect(
      withStoredClaudePersistenceMetadata(handle, {
        provider: "claude-pro",
        sessionId: "session-123",
        metadata: { claudePromptSnapshot: receipt, claudeResolvedModel: resolvedModel },
      }),
    ).toEqual({
      ...handle,
      metadata: { cwd: "/tmp", claudePromptSnapshot: receipt, claudeResolvedModel: resolvedModel },
    });
  });

  test("withStoredClaudePersistenceMetadata never keeps values the client sent", () => {
    const clientReceipt = { sessionId: "session-123", appendHash: "a".repeat(64) };
    const storedReceipt = { sessionId: "session-123", detached: true };
    const clientResolvedModel = { configured: "sonnet", resolved: "spoofed-model" };
    const storedResolvedModel = { configured: "sonnet", resolved: "claude-sonnet-5-6" };
    const handle = {
      provider: "claude",
      sessionId: "session-123",
      metadata: {
        cwd: "/tmp",
        claudePromptSnapshot: clientReceipt,
        claudeResolvedModel: clientResolvedModel,
      },
    };
    const stripped = { ...handle, metadata: { cwd: "/tmp" } };

    expect(withStoredClaudePersistenceMetadata(handle, null)).toEqual(stripped);
    expect(
      withStoredClaudePersistenceMetadata(handle, { provider: "claude", sessionId: "session-123" }),
    ).toEqual(stripped);
    expect(
      withStoredClaudePersistenceMetadata(handle, {
        provider: "claude",
        sessionId: "other-session",
        metadata: {
          claudePromptSnapshot: storedReceipt,
          claudeResolvedModel: storedResolvedModel,
        },
      }),
    ).toEqual(stripped);
    expect(
      withStoredClaudePersistenceMetadata(handle, {
        provider: "claude",
        sessionId: "session-123",
        metadata: {
          claudePromptSnapshot: storedReceipt,
          claudeResolvedModel: storedResolvedModel,
        },
      }),
    ).toEqual({
      ...handle,
      metadata: {
        cwd: "/tmp",
        claudePromptSnapshot: storedReceipt,
        claudeResolvedModel: storedResolvedModel,
      },
    });
  });
});
