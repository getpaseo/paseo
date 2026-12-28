import { describe, expect, test } from "vitest";

import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";

const BASE64URL_256_BIT_RE = /^[A-Za-z0-9_-]{43}$/;

describe("AgentMcpTokenRegistry", () => {
  test("mints a 256-bit random base64url token per agent and reuses it while active", () => {
    const registry = new AgentMcpTokenRegistry();

    expect(registry.get("agent-1")).toBeNull();

    const first = registry.issue("agent-1");
    expect(first).toMatch(BASE64URL_256_BIT_RE);
    expect(registry.issue("agent-1")).toBe(first);
    expect(registry.get("agent-1")).toBe(first);

    const second = registry.issue("agent-2");
    expect(second).toMatch(BASE64URL_256_BIT_RE);
    expect(second).not.toBe(first);

    expect(registry.resolve(first)).toBe("agent-1");
    expect(registry.resolve(second)).toBe("agent-2");
  });

  test("returns null for empty, unknown, or tampered tokens", () => {
    const registry = new AgentMcpTokenRegistry();
    const token = registry.issue("agent-1");

    expect(registry.resolve("")).toBeNull();
    expect(registry.resolve("not-a-valid-token")).toBeNull();
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(registry.resolve(tampered)).toBeNull();
  });

  test("accepts the token of a process an earlier daemon started", () => {
    const earlier = new AgentMcpTokenRegistry().issue("agent-1");
    const registry = new AgentMcpTokenRegistry();
    const replaced = registry.issue("agent-1");

    registry.restore("agent-1", earlier);

    expect(registry.resolve(earlier)).toBe("agent-1");
    expect(registry.issue("agent-1")).toBe(earlier);
    expect(registry.resolve(replaced)).toBeNull();
  });

  test("revokes an agent token immediately and mints a fresh token on subsequent issue", () => {
    const registry = new AgentMcpTokenRegistry();
    const tokenA = registry.issue("agent-a");
    const tokenB = registry.issue("agent-b");

    registry.revoke("agent-a");
    expect(registry.get("agent-a")).toBeNull();
    expect(registry.resolve(tokenA)).toBeNull();
    // Other agents stay unaffected.
    expect(registry.resolve(tokenB)).toBe("agent-b");

    // Revoking an already-absent agent is a no-op.
    registry.revoke("agent-a");
    registry.revoke("unknown-agent");

    const rotatedA = registry.issue("agent-a");
    expect(rotatedA).toMatch(BASE64URL_256_BIT_RE);
    expect(rotatedA).not.toBe(tokenA);
    expect(registry.resolve(tokenA)).toBeNull();
    expect(registry.resolve(rotatedA)).toBe("agent-a");
  });

  test("clear invalidates every active token", () => {
    const registry = new AgentMcpTokenRegistry();
    const token1 = registry.issue("agent-1");
    const token2 = registry.issue("agent-2");

    registry.clear();

    expect(registry.get("agent-1")).toBeNull();
    expect(registry.get("agent-2")).toBeNull();
    expect(registry.resolve(token1)).toBeNull();
    expect(registry.resolve(token2)).toBeNull();
  });
});
