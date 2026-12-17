import { describe, expect, it } from "vitest";

import { permissionRequestTitle } from "./permission-title";

describe("permissionRequestTitle", () => {
  it("names an MCP request by its server and tool over the provider's wording", () => {
    const title = permissionRequestTitle({
      id: "permission-1",
      provider: "codex",
      kind: "tool",
      name: "test_mcp.echo_ping",
      title: "MCP approval: test_mcp",
      mcp: { server: "test_mcp", tool: "echo_ping" },
    });

    expect(title).toBe("test_mcp.echo_ping");
  });

  it("labels a Paseo tool the same way its timeline row does", () => {
    const title = permissionRequestTitle({
      id: "permission-1",
      provider: "claude",
      kind: "tool",
      name: "mcp__paseo__create_agent",
      mcp: { server: "paseo", tool: "create_agent" },
    });

    expect(title).toBe("Create agent");
  });

  it("keeps the provider's title for a request that is not an MCP call", () => {
    const title = permissionRequestTitle({
      id: "permission-1",
      provider: "opencode",
      kind: "tool",
      name: "bash",
      title: "Run shell command",
    });

    expect(title).toBe("Run shell command");
  });
});
