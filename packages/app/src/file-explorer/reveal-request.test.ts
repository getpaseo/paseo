import { beforeEach, describe, expect, it } from "vitest";
import { workspaceRef } from "@/workspace/ref";
import { selectRevealedExplorerPath, useExplorerRevealStore } from "./reveal-request";

describe("useExplorerRevealStore", () => {
  const hostA = workspaceRef("host-a", "ws-1");
  const hostB = workspaceRef("host-b", "ws-1");

  beforeEach(() => {
    useExplorerRevealStore.setState({ pathByWorkspaceKey: {} });
  });

  it("isolates reveal requests across hosts with the same workspaceId", () => {
    const store = useExplorerRevealStore.getState();

    store.request(hostA, "src/a.ts");
    store.request(hostB, "src/b.ts");

    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostA)).toBe("src/a.ts");
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostB)).toBe("src/b.ts");

    useExplorerRevealStore.getState().consume(hostA);

    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostA)).toBeNull();
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostB)).toBe("src/b.ts");
  });

  it("leaves state reference unchanged when consuming an absent workspace request", () => {
    const before = useExplorerRevealStore.getState();

    before.consume(hostA);

    expect(useExplorerRevealStore.getState()).toBe(before);
  });
});
