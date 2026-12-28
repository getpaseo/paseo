import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { useKeyboardShortcutOverrides } from "./use-keyboard-shortcut-overrides";

const STORAGE_KEY = "@paseo:keyboard-shortcut-overrides";

function renderOverrides() {
  const queryClient = new QueryClient();
  return renderHook(() => useKeyboardShortcutOverrides(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

describe("useKeyboardShortcutOverrides", () => {
  afterEach(async () => {
    await AsyncStorage.removeItem(STORAGE_KEY);
  });

  it("loads a plugin rebind saved before ids were dot-only", async () => {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ "plugin-inbox/open": "Mod+Shift+U" }));

    const { result } = renderOverrides();

    await waitFor(() => expect(result.current.overrides).toEqual({ "inbox.open": "Mod+Shift+U" }));
  });
});
