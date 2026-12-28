import { describe, expect, it } from "vitest";
import { parseWorkspaceRef, workspaceRef, workspaceRefFromKey } from "./ref";

describe("workspaceRef", () => {
  it("trims inputs, derives key, and interns identical pairs to the same frozen object", () => {
    const first = workspaceRef("server-1", "workspace-a");
    const second = workspaceRef("  server-1  ", "  workspace-a  ");

    expect(first).toBe(second);
    expect(first).toEqual({
      serverId: "server-1",
      workspaceId: "workspace-a",
      key: "server-1:workspace-a",
    });
    expect(Object.isFrozen(first)).toBe(true);
  });

  it("returns distinct refs when either serverId or workspaceId differs", () => {
    const hostA = workspaceRef("host-a", "shared-id");
    const hostB = workspaceRef("host-b", "shared-id");
    const otherWorkspace = workspaceRef("host-a", "other-id");

    expect(hostA).not.toBe(hostB);
    expect(hostA.key).not.toBe(hostB.key);
    expect(hostA).not.toBe(otherWorkspace);
  });

  it("preserves exact pair identity when colons appear in serverId or workspaceId", () => {
    const colonInServer = workspaceRef("a:b", "c");
    const colonInWorkspace = workspaceRef("a", "b:c");

    expect(colonInServer).not.toBe(colonInWorkspace);
    expect(colonInServer.serverId).toBe("a:b");
    expect(colonInServer.workspaceId).toBe("c");
    expect(colonInWorkspace.serverId).toBe("a");
    expect(colonInWorkspace.workspaceId).toBe("b:c");
  });

  it("throws when serverId or workspaceId is empty or whitespace", () => {
    expect(() => workspaceRef("", "workspace-a")).toThrow();
    expect(() => workspaceRef("   ", "workspace-a")).toThrow();
    expect(() => workspaceRef("server-1", "")).toThrow();
    expect(() => workspaceRef("server-1", "   ")).toThrow();
  });
});

describe("parseWorkspaceRef", () => {
  it("returns the same interned ref as workspaceRef for valid inputs", () => {
    const parsed = parseWorkspaceRef({
      serverId: "  server-1  ",
      workspaceId: "  setup\\workspace\\  ",
    });

    expect(parsed).toBe(workspaceRef("server-1", "setup\\workspace\\"));
    expect(parsed?.key).toBe("server-1:setup\\workspace\\");
  });

  it("returns null for missing, empty, or whitespace inputs", () => {
    expect(parseWorkspaceRef({ serverId: "", workspaceId: "ws" })).toBeNull();
    expect(parseWorkspaceRef({ serverId: "   ", workspaceId: "ws" })).toBeNull();
    expect(parseWorkspaceRef({ serverId: null, workspaceId: "ws" })).toBeNull();
    expect(parseWorkspaceRef({ serverId: undefined, workspaceId: "ws" })).toBeNull();
    expect(parseWorkspaceRef({ serverId: "srv", workspaceId: "" })).toBeNull();
    expect(parseWorkspaceRef({ serverId: "srv", workspaceId: "  " })).toBeNull();
    expect(parseWorkspaceRef({ serverId: "srv", workspaceId: null })).toBeNull();
    expect(parseWorkspaceRef({ serverId: "srv", workspaceId: undefined })).toBeNull();
  });
});

describe("workspaceRefFromKey", () => {
  it("round-trips a key into the same interned WorkspaceRef", () => {
    const ref = workspaceRef("server-1", "C:/repo/main");
    expect(workspaceRefFromKey(ref.key)).toBe(ref);
  });

  it("rejects malformed or incomplete keys", () => {
    expect(workspaceRefFromKey("")).toBeNull();
    expect(workspaceRefFromKey("no-separator")).toBeNull();
    expect(workspaceRefFromKey(":workspace-only")).toBeNull();
    expect(workspaceRefFromKey("server-only:")).toBeNull();
    expect(workspaceRefFromKey("   :workspace")).toBeNull();
    expect(workspaceRefFromKey("server:   ")).toBeNull();
  });
});
