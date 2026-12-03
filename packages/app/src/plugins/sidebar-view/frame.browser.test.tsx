import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { SidebarViewFrame } from "./frame";
import { useSidebarViewSelection, type SidebarViewStorage } from "./selection";

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let defaultRenders = 0;
function DefaultView() {
  defaultRenders++;
  return <div>Default sidebar</div>;
}
function PluginView() {
  return <div>Stored plugin sidebar</div>;
}
function Sidebar({
  storage,
  hostDefault,
  availableViewIds,
}: {
  storage: SidebarViewStorage;
  hostDefault?: string | null;
  availableViewIds?: readonly string[];
}) {
  const selection = useSidebarViewSelection(storage, { hostDefault, availableViewIds });
  const fallback = useMemo(() => <DefaultView />, []);
  const selected =
    selection.state.status === "ready" && selection.state.selection === "example/workspaces";
  const view = selected ? <PluginView /> : null;
  return (
    <SidebarViewFrame state={selection.state} fallback={fallback} reload={selection.reload}>
      {view}
    </SidebarViewFrame>
  );
}
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  defaultRenders = 0;
  client.clear();
});

function deferredStorage() {
  let finishRead: (value: string) => void = () => {
    throw new Error("Read not started");
  };
  const read = new Promise<string>((resolve) => {
    finishRead = resolve;
  });
  const storage: SidebarViewStorage = { getItem: () => read, setItem: async () => {} };
  return { storage, finishRead };
}

it("never renders the default before a stored plugin selection is known", async () => {
  const { storage, finishRead } = deferredStorage();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <Sidebar storage={storage} />
      </QueryClientProvider>,
    ),
  );
  expect(defaultRenders).toBe(0);
  await act(async () => {
    finishRead("example/workspaces");
  });
  await expect.poll(() => container?.textContent).toContain("Stored plugin sidebar");
  expect(defaultRenders).toBe(0);
});

const EMPTY_STORAGE: SidebarViewStorage = {
  getItem: async () => null,
  setItem: async () => {},
};
const AVAILABLE_VIEWS = ["example/workspaces"] as const;

it("applies a host-configured default sidebar view when local storage is empty", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <Sidebar
          storage={EMPTY_STORAGE}
          hostDefault="example/workspaces"
          availableViewIds={AVAILABLE_VIEWS}
        />
      </QueryClientProvider>,
    ),
  );
  await expect.poll(() => container?.textContent).toContain("Stored plugin sidebar");
  expect(defaultRenders).toBe(0);
});
