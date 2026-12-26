import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Text, View } from "react-native";
import { beforeEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { clearFileFilter, FileFilterField, useFileFilterQuery } from "./index";
import { useFileFilterStore } from "./internal/store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function FilterHarness({ workspace, label }: { workspace: WorkspaceRef; label: string }) {
  const query = useFileFilterQuery(workspace);
  return (
    <View testID={`pane-${label}`}>
      <FileFilterField workspace={workspace} />
      <Text testID={`query-${label}`}>{query}</Text>
    </View>
  );
}

describe("FileFilterField cross-host isolation", () => {
  const hostA = workspaceRef("host-a", "ws-shared");
  const hostB = workspaceRef("host-b", "ws-shared");

  beforeEach(() => {
    useFileFilterStore.setState({ queryByWorkspaceKey: {} });
  });

  it("keeps filter input isolated across two mounted workspaces sharing a workspaceId", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <View>
            <FilterHarness workspace={hostA} label="a" />
            <FilterHarness workspace={hostB} label="b" />
          </View>,
        );
      });

      const inputA = container.querySelector(
        '[data-testid="pane-a"] [data-testid="files-filter-input"]',
      );
      const inputB = container.querySelector(
        '[data-testid="pane-b"] [data-testid="files-filter-input"]',
      );
      if (!(inputA instanceof HTMLInputElement) || !(inputB instanceof HTMLInputElement)) {
        throw new Error("Expected both filter inputs to mount");
      }

      await userEvent.click(inputA);
      await userEvent.type(inputA, "alpha");
      await userEvent.click(inputB);
      await userEvent.type(inputB, "beta");

      await expect
        .poll(() => container.querySelector('[data-testid="query-a"]')?.textContent)
        .toBe("alpha");
      await expect
        .poll(() => container.querySelector('[data-testid="query-b"]')?.textContent)
        .toBe("beta");

      await act(async () => {
        clearFileFilter(hostA);
      });

      expect(container.querySelector('[data-testid="query-a"]')?.textContent).toBe("");
      expect(container.querySelector('[data-testid="query-b"]')?.textContent).toBe("beta");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
