import React, { act } from "react";
import type { Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { createRegistriesRoot } from "@/core-actions/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JSDOM } from "jsdom";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { ChangesSurface } from "@/git/diff-pane";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { checkoutPrStatusQueryKey, checkoutStatusQueryKey } from "@/git/query-keys";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import { workspaceRef } from "@/workspace/ref";

const CWD = "/repo";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const SILENT_TOASTS: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };

let root: Root | null = null;

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  for (const [key, value] of [
    ["React", React],
    ["IS_REACT_ACT_ENVIRONMENT", true],
    ["window", dom.window],
    ["document", dom.window.document],
    ["HTMLElement", dom.window.HTMLElement],
    ["Node", dom.window.Node],
    ["navigator", dom.window.navigator],
  ] as const) {
    vi.stubGlobal(key, value);
  }
  useSessionStore.setState((state) => ({
    ...state,
    sessions: {
      "srv-1": {
        serverInfo: { features: { forgeProviders: true } },
        workspaces: new Map(),
      } as unknown as (typeof state.sessions)[string],
    },
  }));
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => act(() => root?.unmount()));

describe("Changes callout for an unrecognized host", () => {
  it("tells the user to run tea login add", () => {
    const model = createTestWorkspaceScreenModel(workspaceRef("srv-1", "ws-1"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(checkoutStatusQueryKey("srv-1", CWD), {
      cwd: CWD,
      isGit: true,
      remoteUrl: "https://git.example.test/acme/repo.git",
      error: null,
    });
    queryClient.setQueryData(checkoutPrStatusQueryKey("srv-1", CWD), {
      cwd: CWD,
      status: null,
      githubFeaturesEnabled: false,
      authState: "unauthenticated",
      forge: "git.example.test",
      error: null,
      requestId: "pr-1",
    });
    act(() => {
      root?.render(
        <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
          <ViewportProvider>
            <QueryClientProvider client={queryClient}>
              <ToastApiProvider api={SILENT_TOASTS}>
                <PortalProvider>
                  <WorkspaceScreenModelProvider model={model}>
                    <ChangesSurface
                      workspace={workspaceRef("srv-1", "ws-1")}
                      tabId="changes-callout"
                      cwd={CWD}
                    />
                  </WorkspaceScreenModelProvider>
                </PortalProvider>
              </ToastApiProvider>
            </QueryClientProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>,
      );
    });
    const text = document.querySelector('[data-testid="forge-setup-callout"]')?.textContent ?? "";
    expect(i18n.language).toBe("en");
    expect(text).toBe(
      "Run gh auth login, glab auth login, or tea login add to use git.example.test features.",
    );
  });
});
