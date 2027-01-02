/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { defineSettings } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => read }));

import { useSettings } from "./use-settings";

const definition = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({ label: z.string() }),
});

function renderSettings() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, ...renderHook(() => useSettings(definition, "installation"), { wrapper }) };
}

describe("useSettings", () => {
  beforeEach(() => {
    read.mockReset();
  });

  it("stays ready with the last values when a later read fails", async () => {
    read.mockResolvedValueOnce({ status: "ready", revision: "r1", values: { label: "Saved" } });
    const { client, result, rerender } = renderSettings();
    await waitFor(() => expect(result.current.status).toBe("ready"));

    read.mockRejectedValueOnce(new Error("Host disconnected"));
    await act(() => client.invalidateQueries());
    expect(client.getQueryCache().getAll()[0]?.state.status).toBe("error");
    rerender();

    expect(result.current).toMatchObject({
      status: "ready",
      revision: "r1",
      values: { label: "Saved" },
    });
  });

  it("reports an error when the first read fails", async () => {
    read.mockRejectedValueOnce(new Error("Host disconnected"));
    const { result } = renderSettings();

    await waitFor(() =>
      expect(result.current).toMatchObject({ status: "error", error: "Host disconnected" }),
    );
  });
});
