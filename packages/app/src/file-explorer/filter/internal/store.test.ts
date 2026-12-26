import { beforeEach, describe, expect, it } from "vitest";
import { workspaceRef } from "@/workspace/ref";
import { clearFileFilter } from "../index";
import { useFileFilterStore } from "./store";

describe("useFileFilterStore", () => {
  const hostA = workspaceRef("host-a", "ws-1");
  const hostB = workspaceRef("host-b", "ws-1");

  beforeEach(() => {
    useFileFilterStore.setState({ queryByWorkspaceKey: {} });
  });

  it("isolates filter queries across hosts with the same workspaceId", () => {
    useFileFilterStore.getState().setQuery(hostA, "alpha");
    useFileFilterStore.getState().setQuery(hostB, "beta");

    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostA.key]).toBe("alpha");
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostB.key]).toBe("beta");

    clearFileFilter(hostA);

    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostA.key]).toBe("");
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostB.key]).toBe("beta");
  });
});
