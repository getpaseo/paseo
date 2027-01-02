import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, test } from "vitest";
import { OpenCodeHttpError } from "../http-error.js";
import { bridgeBindings } from "./shared-service.js";

type PluginListResult = Awaited<ReturnType<OpenCodeClient["plugin"]["list"]>>;
type RpcCallInput = Parameters<OpenCodeClient["rpc"]["call"]>[0];
type RpcCallResult = Awaited<ReturnType<OpenCodeClient["rpc"]["call"]>>;

const TEST_BRIDGE_TOKEN = "bridge-secret-token-0123456789abcdef";

function pluginInventory(state: PluginListResult["data"][number]["state"]): PluginListResult {
  return {
    location: { directory: "/work" },
    data: [{ id: "paseo", source: { type: "builtin" }, features: { rpc: true }, state }],
  };
}

function createBridge(options?: { hasMcpTools?: boolean }) {
  return {
    sharedV2Connection: (baseUrl = "http://127.0.0.1:4096") => ({
      baseUrl,
      token: TEST_BRIDGE_TOKEN,
    }),
    hasMcpTools: () => options?.hasMcpTools ?? false,
  };
}

function createClient(options: {
  pluginList: () => Promise<PluginListResult>;
  rpcCall?: (input: RpcCallInput) => Promise<RpcCallResult>;
}) {
  const rpcCalls: RpcCallInput[] = [];
  return {
    rpcCalls,
    client: {
      plugin: { list: options.pluginList },
      rpc: {
        call: async (input: RpcCallInput): Promise<RpcCallResult> => {
          rpcCalls.push(input);
          if (options.rpcCall) return options.rpcCall(input);
          return { output: { features: { mcpTools: true } } };
        },
      },
    },
  };
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Expected an Error rejection, received ${String(error)}`, { cause: error });
  }
  throw new Error("Expected the promise to reject");
}

function nestedTransportError(message: string, code: string): Error {
  const leaf = Object.assign(new Error(message), { code });
  const fetchFailed = new Error("fetch failed", { cause: leaf });
  return new Error("Transport", { cause: fetchFailed });
}

describe("OpenCode v2 bridge session binding errors", () => {
  test("reports a failed Paseo plugin check separately from the bind RPC", async () => {
    const { client, rpcCalls } = createClient({
      pluginList: async () => pluginInventory({ status: "failed", error: "boom" }),
    });

    const error = await captureError(
      bridgeBindings(client, createBridge(), undefined, "/opt/paseo/plugin").bindSession(
        "s1",
        "/work",
      ),
    );

    expect(error.message).toContain("Cannot verify the Paseo tool bridge plugin in OpenCode");
    expect(error.message).toContain("Install the plugin from /opt/paseo/plugin");
    expect(error.message).toContain("boom");
    expect(error.message).not.toContain("Configure a reachable bridge URL");
    expect(rpcCalls).toHaveLength(0);
  });

  test("includes nested causes and error codes when the plugin inventory request fails", async () => {
    const transportError = nestedTransportError("socket hang up", "ECONNRESET");
    const { client } = createClient({
      pluginList: async () => {
        throw transportError;
      },
    });

    const error = await captureError(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    );

    expect(error.message).toContain("Cannot verify the Paseo tool bridge plugin in OpenCode");
    expect(error.message).toContain("Transport: fetch failed: socket hang up (ECONNRESET)");
    expect(error.message).not.toContain("Configure a reachable bridge URL");
    expect(error.cause).toBe(transportError);
  });

  test("reports a bind RPC transport failure with ECONNREFUSED without duplicating the code", async () => {
    const transportError = nestedTransportError(
      "connect ECONNREFUSED 127.0.0.1:4096",
      "ECONNREFUSED",
    );
    const { client, rpcCalls } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw transportError;
      },
    });

    const error = await captureError(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    );

    expect(error.message).toContain("Cannot bind the OpenCode session to the Paseo tool bridge");
    expect(error.message).toContain("Configure a reachable bridge URL");
    expect(error.message).toContain("Transport: fetch failed: connect ECONNREFUSED 127.0.0.1:4096");
    expect(error.message).not.toContain("(ECONNREFUSED)");
    expect(error.message).not.toContain("Install the plugin");
    expect(error.cause).toBe(transportError);
    expect(rpcCalls).toEqual([
      {
        location: { directory: "/work" },
        rpcID: "paseo.bridge",
        method: "bind",
        input: { sessionID: "s1", baseUrl: "http://127.0.0.1:4096", token: TEST_BRIDGE_TOKEN },
      },
    ]);
  });

  test("surfaces HTTP failure details and dual-stack AggregateError causes", async () => {
    const httpTransport = new Error("Transport", {
      cause: new OpenCodeHttpError({
        operation: "/api/rpc/call",
        status: 500,
        html: false,
      }),
    });
    const { client: httpClient } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw httpTransport;
      },
    });

    const httpError = await captureError(
      bridgeBindings(httpClient, createBridge()).bindSession("s1", "/work"),
    );
    expect(httpError.message).toContain("Transport: OpenCode /api/rpc/call failed (HTTP 500)");

    const aggregateTransport = new Error("Transport", {
      cause: new TypeError("fetch failed", {
        cause: Object.assign(
          new AggregateError(
            [
              Object.assign(new Error("connect ECONNREFUSED ::1:4096"), { code: "ECONNREFUSED" }),
              Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4096"), {
                code: "ECONNREFUSED",
              }),
            ],
            "",
          ),
          { code: "ECONNREFUSED" },
        ),
      }),
    });
    const { client: aggregateClient } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw aggregateTransport;
      },
    });

    const aggregateError = await captureError(
      bridgeBindings(aggregateClient, createBridge()).bindSession("s1", "/work"),
    );
    expect(aggregateError.message).toContain(
      "Transport: fetch failed: connect ECONNREFUSED ::1:4096",
    );
  });

  test("terminates cleanly on circular error cause chains", async () => {
    const outer = new Error("Transport");
    const inner = new Error("fetch failed", { cause: outer });
    outer.cause = inner;
    const { client } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw outer;
      },
    });

    const error = await captureError(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    );

    expect(error.message).toContain("Transport: fetch failed");
    expect(error.cause).toBe(outer);
  });

  test("redacts bridge tokens, auth headers, and URL credentials from formatted causes", async () => {
    const leakyError = new Error("Transport", {
      cause: new Error(
        `Authorization: Basic dXNlcjpwYXNz failed for https://opencode:pw@bridge.example.com with Bearer other-secret-123 and ${TEST_BRIDGE_TOKEN}`,
      ),
    });
    const { client } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw leakyError;
      },
    });

    const error = await captureError(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    );

    expect(error.message).not.toContain(TEST_BRIDGE_TOKEN);
    expect(error.message).not.toContain("dXNlcjpwYXNz");
    expect(error.message).not.toContain("opencode:pw");
    expect(error.message).not.toContain("other-secret-123");
    expect(error.message).toContain("Authorization: Basic [redacted]");
    expect(error.message).toContain("https://[redacted]@bridge.example.com");
    expect(error.message).toContain("Bearer [redacted]");
  });

  test("formats plain tagged RPC error objects without stringifying raw fields", async () => {
    const { client } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => {
        throw {
          _tag: "RpcInternalError",
          message: "bridge handler crashed",
          data: { secret: "must-not-appear" },
        };
      },
    });

    const error = await captureError(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    );

    expect(error.message).toContain("bridge handler crashed");
    expect(error.message).not.toContain("[object Object]");
    expect(error.message).not.toContain("must-not-appear");
  });

  test("resolves when the plugin is active and preserves output error and MCP feature checks", async () => {
    const { client, rpcCalls } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
    });

    await expect(
      bridgeBindings(client, createBridge()).bindSession("s1", "/work"),
    ).resolves.toBeUndefined();
    expect(rpcCalls).toHaveLength(1);

    const { client: outputErrorClient } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => ({ output: { error: "Conflicting Paseo tool definition: foo" } }),
    });
    await expect(
      bridgeBindings(outputErrorClient, createBridge()).bindSession("s1", "/work"),
    ).rejects.toThrow("Conflicting Paseo tool definition: foo");

    const { client: missingMcpClient } = createClient({
      pluginList: async () => pluginInventory({ status: "active" }),
      rpcCall: async () => ({ output: { features: { mcpTools: false } } }),
    });
    await expect(
      bridgeBindings(
        missingMcpClient,
        createBridge({ hasMcpTools: true }),
        undefined,
        "/opt/paseo/plugin",
      ).bindSession("s1", "/work"),
    ).rejects.toThrow("Update OpenCode to 2.0.29 or newer");
  });
});
