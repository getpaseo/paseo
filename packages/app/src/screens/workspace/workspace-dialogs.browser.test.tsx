import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { WorkspaceDialogs } from "@/screens/workspace/workspace-dialogs";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-dialogs", "ws-dialogs");
const RENAME_MODAL = "workspace-tab-rename-modal-agent-agent-1";

const queryClient = new QueryClient();
let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount() {
  const model = createTestWorkspaceScreenModel(WORKSPACE);
  const core = createCoreRegistries();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (visible: boolean) =>
    act(() =>
      root?.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <CoreRegistriesProvider registries={core}>
              <WorkspaceProvider workspace={WORKSPACE}>
                <WorkspaceScreenModelProvider model={model}>
                  <WorkspaceDialogs visible={visible} />
                </WorkspaceScreenModelProvider>
              </WorkspaceProvider>
            </CoreRegistriesProvider>
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
  render(true);
  return { model, render };
}

function isShown(testId: string): boolean {
  return document.querySelector(`[data-testid="${testId}"]`) !== null;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("WorkspaceDialogs", () => {
  it("hides an open rename dialog while the workspace is hidden, and brings it back", async () => {
    const view = mount();
    expect(isShown(RENAME_MODAL)).toBe(false);

    act(() => view.model.dialogs.openRenameTab({ target: { kind: "agent", agentId: "agent-1" } }));
    await expect.poll(() => isShown(RENAME_MODAL)).toBe(true);

    view.render(false);
    await expect.poll(() => isShown(RENAME_MODAL)).toBe(false);
    expect(view.model.dialogs.getSnapshot().renamingTab?.id).toBe("agent-1");

    view.render(true);
    await expect.poll(() => isShown(RENAME_MODAL)).toBe(true);
  });

  it("shows the import sheet only while the workspace is visible", async () => {
    const view = mount();

    act(() => view.model.dialogs.openImportSheet());
    await expect.poll(() => isShown("import-session-sheet")).toBe(true);

    view.render(false);
    await expect.poll(() => isShown("import-session-sheet")).toBe(false);
    expect(view.model.dialogs.getSnapshot().isImportSheetOpen).toBe(true);
  });
});
