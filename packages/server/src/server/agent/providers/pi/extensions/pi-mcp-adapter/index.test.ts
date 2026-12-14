import { describe, expect, test } from "vitest";
import { createPiExtensionHost } from "../index.js";
import {
  parseToolArgs,
  parseToolResult,
  type PiToolResult,
  type PiTrackedToolCall,
} from "../../tool-call-mapper.js";

function mapping(toolCall: PiTrackedToolCall, result: PiToolResult, serverNames: string[] = []) {
  return createPiExtensionHost(undefined, undefined, undefined, serverNames).mapToolCall({
    callId: "test-call",
    toolName: toolCall.toolName,
    args: toolCall.args,
    status: result ? "completed" : "running",
    result,
  });
}
function resolveToolCallName(toolCall: PiTrackedToolCall, result: PiToolResult) {
  return mapping(toolCall, result)?.name ?? toolCall.toolName;
}

describe("pi-mcp-adapter adapter", () => {
  test("normalizes Pi MCP proxy calls from requested tool args while running", () => {
    const toolCall = parseToolArgs("mcp", {
      tool: "paseo_list_models",
      args: '{"provider":"pi"}',
    });

    expect(resolveToolCallName(toolCall, null)).toBe("paseo.list_models");
  });

  test("normalizes Pi MCP proxy calls from result details when completed", () => {
    const toolCall = parseToolArgs("mcp", {
      tool: "paseo_list_models",
      args: '{"provider":"pi"}',
    });
    const result = parseToolResult({
      content: [{ type: "text", text: "(empty result)" }],
      details: {
        mode: "call",
        server: "paseo",
        tool: "list_models",
      },
    });

    expect(resolveToolCallName(toolCall, result)).toBe("paseo.list_models");
  });

  test("names the MCP server and tool the adapter reports on the result", () => {
    const result = parseToolResult({
      content: [{ type: "text", text: "pong: hello" }],
      details: { mode: "call", server: "test_mcp", tool: "echo_ping" },
    });

    expect(mapping(parseToolArgs("mcp", { tool: "test_mcp_echo_ping" }), result)).toMatchObject({
      name: "test_mcp.echo_ping",
      mcp: { server: "test_mcp", tool: "echo_ping" },
    });
  });

  test("splits a running proxy call against the session's MCP servers", () => {
    const toolCall = parseToolArgs("mcp", { tool: "test_mcp_echo_ping" });

    expect(mapping(toolCall, null, ["test_mcp"])).toMatchObject({
      name: "test_mcp.echo_ping",
      mcp: { server: "test_mcp", tool: "echo_ping" },
    });
  });

  test("reports no MCP identity when the server would be a guess", () => {
    const toolCall = parseToolArgs("mcp", { tool: "test_mcp_echo_ping" });

    expect(mapping(toolCall, null)?.mcp).toBeUndefined();
    expect(mapping(toolCall, null, ["test", "test_mcp"])?.mcp).toBeUndefined();
  });

  test("identifies Pi's own MCP tools and the adapter's direct tools", () => {
    const mcp = { server: "test_mcp", tool: "echo_ping" };
    const result = parseToolResult({
      content: [{ type: "text", text: "pong: hello" }],
      details: mcp,
    });

    expect(mapping(parseToolArgs("mcp__test_mcp__echo_ping", {}), null, ["test_mcp"])?.mcp).toEqual(
      mcp,
    );
    expect(mapping(parseToolArgs("test_mcp_echo_ping", {}), result)?.mcp).toEqual(mcp);
  });

  test("leaves a tool that is not an MCP call alone", () => {
    const result = parseToolResult({
      content: [{ type: "text", text: "ok" }],
      details: { server: "test_mcp", tool: "echo_ping" },
    });

    expect(mapping(parseToolArgs("bash", { command: "ls" }), result)).toBeUndefined();
    expect(mapping(parseToolArgs("test_mcp_search", {}), null, ["test_mcp"])).toBeUndefined();
  });

  // Given the server, the adapter accepts its own prefixed name (`github_search` for `search`) and
  // the tool's real name (a tool called `github_search`), so the request alone cannot tell them apart.
  test("waits for the result when a requested name may or may not carry the server prefix", () => {
    for (const toolCall of [
      parseToolArgs("mcp__github", { tool: "github_search" }),
      parseToolArgs("mcp", { server: "github", tool: "github_search" }),
    ]) {
      const running = mapping(toolCall, null, ["github"]);
      expect(running?.name).toBe("github.github_search");
      expect(running?.mcp).toBeUndefined();

      const result = parseToolResult({
        content: [{ type: "text", text: "found" }],
        details: { mode: "call", server: "github", tool: "github_search" },
      });
      expect(mapping(toolCall, result, ["github"])?.mcp).toEqual({
        server: "github",
        tool: "github_search",
      });
    }
  });

  // pi-mcp-adapter 2.32 registers one proxy per server, named `mcp__<server>` ("-" becomes "_").
  test("identifies a call through a server's own proxy tool, running and completed", () => {
    const toolCall = parseToolArgs("mcp__test_mcp", {
      tool: "echo_ping",
      args: { message: "hello" },
    });
    const result = parseToolResult({
      content: [{ type: "text", text: "pong: hello" }],
      details: { mode: "call", server: "test_mcp", tool: "echo_ping" },
    });
    const identified = {
      name: "test_mcp.echo_ping",
      mcp: { server: "test_mcp", tool: "echo_ping" },
    };

    expect(mapping(toolCall, null, ["test_mcp"])).toMatchObject(identified);
    expect(mapping(toolCall, result)).toMatchObject(identified);
    expect(
      mapping(parseToolArgs("mcp__my_docs", { tool: "search" }), null, ["my-docs"])?.mcp,
    ).toEqual({ server: "my-docs", tool: "search" });
  });
});
