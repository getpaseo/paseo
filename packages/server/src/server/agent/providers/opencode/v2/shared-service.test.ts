import { describe, expect, test, vi } from "vitest";
import { bridgeBindings } from "./shared-service.js";

function createBridge() {
  return {
    sharedV2Connection: () => ({ baseUrl: "http://127.0.0.1:4096" }),
    hasMcpTools: () => false,
  };
}

function createClient(pluginList: () => Promise<unknown>, rpcCall = vi.fn()) {
  return {
    plugin: { list: pluginList },
    rpc: { call: rpcCall },
  };
}

function bindWith(client: ReturnType<typeof createClient>, pluginDirectory?: string) {
  return bridgeBindings(
    client as unknown as Parameters<typeof bridgeBindings>[0],
    createBridge() as unknown as Parameters<typeof bridgeBindings>[1],
    undefined,
    pluginDirectory,
  );
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected the promise to reject");
}

function nestedTransportError(): Error {
  const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const fetchFailed = new Error("fetch failed", { cause: reset });
  return new Error("Transport", { cause: fetchFailed });
}

describe("OpenCode v2 bridge session binding errors", () => {
  test("reports a failed Paseo plugin check separately from the bind RPC", async () => {
    const rpcCall = vi.fn();
    const client = createClient(
      async () => ({ data: [{ id: "paseo", state: { status: "failed", error: "boom" } }] }),
      rpcCall,
    );

    const error = await captureError(
      bindWith(client, "/opt/paseo/plugin").bindSession("s1", "/work"),
    );

    expect(error.message).toContain("Cannot verify the Paseo tool bridge plugin in OpenCode");
    expect(error.message).toContain("Install the plugin from /opt/paseo/plugin");
    expect(error.message).toContain("boom");
    expect(rpcCall).not.toHaveBeenCalled();
  });

  test("includes nested causes when the plugin inventory request fails", async () => {
    const transportError = nestedTransportError();
    const client = createClient(async () => {
      throw transportError;
    });

    const error = await captureError(bindWith(client).bindSession("s1", "/work"));

    expect(error.message).toContain("Cannot verify the Paseo tool bridge plugin in OpenCode");
    expect(error.message).toContain("Transport: fetch failed: socket hang up (ECONNRESET)");
    expect(error.message).not.toContain("Configure a reachable bridge URL");
    expect(error.cause).toBe(transportError);
  });

  test("reports a bind RPC failure with nested causes and the bind request context", async () => {
    const transportError = nestedTransportError();
    const rpcCall = vi.fn(async () => {
      throw transportError;
    });
    const client = createClient(
      async () => ({ data: [{ id: "paseo", state: { status: "active" } }] }),
      rpcCall,
    );

    const error = await captureError(bindWith(client).bindSession("s1", "/work"));

    expect(error.message).toContain("Cannot bind the OpenCode session to the Paseo tool bridge");
    expect(error.message).toContain("Configure a reachable bridge URL");
    expect(error.message).toContain("Transport: fetch failed: socket hang up (ECONNRESET)");
    expect(error.message).not.toContain("Install the plugin");
    expect(error.cause).toBe(transportError);
    expect(rpcCall).toHaveBeenCalledWith({
      location: { directory: "/work" },
      rpcID: "paseo.bridge",
      method: "bind",
      input: { sessionID: "s1", baseUrl: "http://127.0.0.1:4096" },
    });
  });

  test("resolves when the plugin is active and the bind succeeds", async () => {
    const rpcCall = vi.fn(async () => ({ output: { features: { mcpTools: true } } }));
    const client = createClient(
      async () => ({ data: [{ id: "paseo", state: { status: "active" } }] }),
      rpcCall,
    );

    await expect(bindWith(client).bindSession("s1", "/work")).resolves.toBeUndefined();
    expect(rpcCall).toHaveBeenCalledTimes(1);
  });
});
