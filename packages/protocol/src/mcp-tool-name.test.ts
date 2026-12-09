import { describe, expect, it } from "vitest";

import { parseMcpToolName } from "./mcp-tool-name.js";

describe("parseMcpToolName", () => {
  const servers = ["test_mcp", "paseo"];

  it.each(["mcp__test_mcp__echo_ping", "mcp_test_mcp_echo_ping", "test_mcp.echo_ping"])(
    "reads %s against a configured server",
    (name) => {
      expect(parseMcpToolName(name, servers)).toEqual({ server: "test_mcp", tool: "echo_ping" });
    },
  );

  it("leaves a name unread when its server is not configured", () => {
    expect(parseMcpToolName("mcp__other__echo_ping", servers)).toBeUndefined();
    expect(parseMcpToolName("read_file", ["read"])).toBeUndefined();
    expect(parseMcpToolName("test_mcp.", servers)).toBeUndefined();
  });

  it("leaves a name unread when two configured servers claim it", () => {
    expect(parseMcpToolName("mcp_local_tools_echo", ["local", "local_tools"])).toBeUndefined();
  });
});
