/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFetchQueries } from "./query";

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useFetchQueries with retainKey", () => {
  it("retains the previous query result without flashing undefined when queryKey changes", async () => {
    const resolvers = new Map<string, (value: string[]) => void>();
    const wrapper = createWrapper();
    const observedData: Array<string[] | undefined> = [];

    const { result, rerender } = renderHook(
      ({ search, enabled }: { search: string; enabled: boolean }) => {
        const queries = useFetchQueries(
          enabled
            ? [
                {
                  retainKey: "host-1",
                  queryKey: ["archive-search", "host-1", search],
                  queryFn: () =>
                    new Promise<string[]>((resolve) => {
                      resolvers.set(search, resolve);
                    }),
                  dataShape: "list" as const,
                  staleTimeMs: 0,
                },
              ]
            : [],
        );
        observedData.push(queries[0]?.data);
        return queries[0];
      },
      { wrapper, initialProps: { search: "b", enabled: true } },
    );

    expect(result.current?.isLoading).toBe(true);
    expect(result.current?.data).toBeUndefined();

    await act(async () => {
      resolvers.get("b")?.(["Billing cleanup"]);
    });
    await waitFor(() => expect(result.current?.data).toEqual(["Billing cleanup"]));

    observedData.length = 0;
    rerender({ search: "bi", enabled: true });

    // Every frame after the queryKey change keeps ["Billing cleanup"] while "bi" is in flight.
    expect(result.current?.data).toEqual(["Billing cleanup"]);
    expect(result.current?.isPlaceholderData).toBe(true);
    expect(observedData.every((entry) => entry !== undefined)).toBe(true);

    await act(async () => {
      resolvers.get("bi")?.(["Billing cleanup", "Bills"]);
    });
    await waitFor(() => expect(result.current?.data).toEqual(["Billing cleanup", "Bills"]));
    expect(result.current?.isPlaceholderData).toBe(false);

    // Disabling the search drops the retained entry so a fresh search does not inherit stale hits.
    rerender({ search: "", enabled: false });
    expect(result.current).toBeUndefined();
    rerender({ search: "z", enabled: true });
    expect(result.current?.data).toBeUndefined();
    expect(result.current?.isLoading).toBe(true);
  });
});
