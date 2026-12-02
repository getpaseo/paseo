// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { queryClient as appQueryClient } from "@/data/query-client";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { runPluginClientBundle, type PluginClientRuntime } from "./evaluate";

const runtime = {} as unknown as PluginClientRuntime;

function loadUseSendShortcut(): () => string {
  const plugin = runPluginClientBundle(
    { serverId: "test-host", pluginId: "send-shortcut" },
    `(function(require) {
      const { useSendShortcut } = require("@getpaseo/plugin/client");
      return { default(plugin) {
        plugin.addScreen({ id: "hook", title: "Hook", Component: useSendShortcut });
        return function() {};
      } };
    })`,
    runtime,
  );
  return plugin.surfaces[0]!.Component as unknown as () => string;
}

function setAppSendShortcut(sendShortcut: "enter" | "mod-enter"): void {
  appQueryClient.setQueryData(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_CLIENT_SETTINGS, sendShortcut });
}

describe("useSendShortcut in plugin client code", () => {
  afterEach(() => {
    appQueryClient.removeQueries({ queryKey: APP_SETTINGS_QUERY_KEY });
  });

  it("reads the app's setting under the plugin's own query client and follows changes", async () => {
    setAppSendShortcut("mod-enter");
    const useSendShortcut = loadUseSendShortcut();
    const pluginQueryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={pluginQueryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useSendShortcut(), { wrapper });
    expect(result.current).toBe("mod-enter");

    act(() => setAppSendShortcut("enter"));
    await waitFor(() => expect(result.current).toBe("enter"));
  });
});
