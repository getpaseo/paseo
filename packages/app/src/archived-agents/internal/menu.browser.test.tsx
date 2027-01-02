import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArchivedAgentsMenu, type WorkspaceRef } from "@/archived-agents";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { connectHostRuntime, createConnectedHostClient } from "@/test/connected-host";

interface RowProps {
  children?: ReactNode;
  trailing?: ReactNode;
  testID?: string;
}

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: RowProps) => React.createElement(React.Fragment, null, children),
  DropdownMenuTrigger: ({ children }: RowProps) => React.createElement("span", null, children),
  DropdownMenuContent: ({ children }: RowProps) => React.createElement("div", null, children),
  DropdownMenuCheckboxItem: ({ children }: RowProps) => React.createElement("div", null, children),
  DropdownMenuLabel: ({ children }: RowProps) => React.createElement("div", null, children),
  DropdownMenuItem: ({ children, trailing, testID }: RowProps) =>
    React.createElement(
      "div",
      { "data-testid": testID },
      children,
      React.createElement(
        "span",
        { "data-testid": testID ? `${testID}-trailing` : undefined },
        trailing,
      ),
    ),
  DropdownMenuHint: ({ children, testID }: RowProps) =>
    React.createElement("div", { "data-testid": testID }, children),
  DropdownMenuSeparator: () => React.createElement("div", { role: "separator" }),
  DropdownMenuSubTrigger: ({ children, testID }: RowProps) =>
    React.createElement("div", { "data-testid": testID }, children),
  useDropdownMenuClose: () => () => {},
}));

const SERVER_ID = "archived-menu-language-server";
const WORKSPACE_ID = "archived-menu-language-workspace";
const WORKSPACE: WorkspaceRef = { serverId: SERVER_ID, workspaceId: WORKSPACE_ID };
const ROW_TIME = '[data-testid="archived-agents-menu-agent-lang-1-trailing"]';

function ArchivedAgentsPage({ workspace }: { workspace: WorkspaceRef }): ReactNode {
  const menu = useArchivedAgentsMenu(workspace);
  return menu.pages[0]?.content ?? null;
}

describe("archived agents menu timestamps", () => {
  let root: Root;
  let host: HTMLDivElement;
  let queryClient: QueryClient;
  const createdStores: Awaited<ReturnType<typeof connectHostRuntime>>[] = [];

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    queryClient = new QueryClient();
  });

  afterEach(async () => {
    act(() => root.unmount());
    host.remove();
    for (const store of createdStores.splice(0)) {
      store.syncHosts([]);
    }
    void getHostRuntimeStore();
    await i18n.changeLanguage("en");
    vi.unstubAllGlobals();
  });

  it("rewrites archived agent timestamps when the app language changes", async () => {
    await i18n.changeLanguage("en");
    const archivedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const fetchHistory = vi.fn().mockResolvedValue({
      entries: [
        {
          agent: {
            id: "lang-1",
            title: "Archived agent lang-1",
            provider: "codex",
            archivedAt,
            updatedAt: archivedAt,
          },
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    });
    const client = createConnectedHostClient({
      serverId: SERVER_ID,
      features: { workspaceArchiveList: true, archivedAgentsFilter: true },
      answers: { fetchAgentHistory: fetchHistory },
    });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client });
    createdStores.push(store);

    act(() => {
      root.render(
        <HostRuntimeStoreProvider store={store}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <ArchivedAgentsPage workspace={WORKSPACE} />
            </I18nextProvider>
          </QueryClientProvider>
        </HostRuntimeStoreProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(host.querySelector(ROW_TIME)?.textContent).toBe("5m");
    });

    await act(async () => {
      await i18n.changeLanguage("fr");
    });
    expect(host.querySelector(ROW_TIME)?.textContent).toBe("5 min");

    await act(async () => {
      await i18n.changeLanguage("en");
    });
    expect(host.querySelector(ROW_TIME)?.textContent).toBe("5m");
  });
});
