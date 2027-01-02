import { describe, expect, test } from "vitest";

import type { AgentSessionConfig } from "./agent-sdk-types.js";
import {
  hasInternalPaseoMcpServer,
  stripInternalPaseoMcpServer,
  withRuntimePaseoMcpServer,
} from "./runtime-mcp-config.js";

const BASE_CONFIG: AgentSessionConfig = {
  provider: "claude",
  cwd: "/tmp/agent",
};

describe("withRuntimePaseoMcpServer", () => {
  test("injects the paseo MCP server with a callerAgentId-scoped URL and bearer header", () => {
    const first = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token-1",
    });
    const second = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-2",
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token-2",
    });

    expect(first.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
      headers: { Authorization: "Bearer cap-token-1" },
    });
    expect(second.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-2",
      headers: { Authorization: "Bearer cap-token-2" },
    });
    expect(hasInternalPaseoMcpServer(first)).toBe(true);
    expect(hasInternalPaseoMcpServer(second)).toBe(true);
  });

  test("percent-encodes special characters in agentId and omits callerAgentId when blank", () => {
    const encoded = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent/1&x=2",
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token",
    });
    expect(encoded.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent%2F1%26x%3D2",
      headers: { Authorization: "Bearer cap-token" },
    });

    const blank = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "   ",
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: "cap-token",
    });
    expect(blank.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents",
      headers: { Authorization: "Bearer cap-token" },
    });
  });

  test("omits the header when no token is available", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
      mcpAuthToken: null,
    });

    expect(result.mcpServers?.paseo).toEqual({
      type: "http",
      url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
    });
  });

  test("does not inject when no MCP base URL is configured", () => {
    const result = withRuntimePaseoMcpServer({
      config: BASE_CONFIG,
      agentId: "agent-1",
      mcpBaseUrl: null,
      mcpAuthToken: "cap-token",
    });

    expect(result.mcpServers).toBeUndefined();
    expect(hasInternalPaseoMcpServer(result)).toBe(false);
  });

  test("strips internal paseo MCP servers with or without query params and bearer headers", () => {
    const strippedScoped = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          headers: { Authorization: "Bearer secret-agent-token" },
        },
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    });
    expect(strippedScoped.mcpServers).toEqual({
      custom: { type: "stdio", command: "custom-mcp" },
    });

    const strippedUnscoped = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/_internal/mcp/agents",
          headers: { Authorization: "Bearer secret-agent-token" },
        },
      },
    });
    expect(strippedUnscoped.mcpServers).toBeUndefined();

    const strippedLegacy = stripInternalPaseoMcpServer({
      ...BASE_CONFIG,
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1",
          headers: { Authorization: "Bearer legacy-token" },
        },
      },
    });
    expect(strippedLegacy.mcpServers).toBeUndefined();
  });
});
