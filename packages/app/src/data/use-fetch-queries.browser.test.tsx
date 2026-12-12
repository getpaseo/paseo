import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useFetchQueries } from "./query";

afterEach(cleanup);

function Probe({
  search,
  enabled,
  resolvers,
  observedData,
}: {
  search: string;
  enabled: boolean;
  resolvers: Map<string, (value: string[]) => void>;
  observedData: Array<string[] | undefined>;
}) {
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
  const current = queries[0];
  observedData.push(current?.data);
  return (
    <div>
      <span data-testid="loading">{String(Boolean(current?.isLoading))}</span>
      <span data-testid="placeholder">{String(Boolean(current?.isPlaceholderData))}</span>
      <span data-testid="data">{current?.data ? current.data.join(",") : "none"}</span>
    </div>
  );
}

describe("useFetchQueries with retainKey", () => {
  it("retains the previous query result without flashing undefined when queryKey changes", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const resolvers = new Map<string, (value: string[]) => void>();
    const observedData: Array<string[] | undefined> = [];

    const view = render(
      <QueryClientProvider client={client}>
        <Probe search="b" enabled resolvers={resolvers} observedData={observedData} />
      </QueryClientProvider>,
    );

    expect(view.getByTestId("loading").textContent).toBe("true");
    expect(view.getByTestId("data").textContent).toBe("none");

    await act(async () => {
      resolvers.get("b")?.(["Billing cleanup"]);
    });
    await waitFor(() => expect(view.getByTestId("data").textContent).toBe("Billing cleanup"));

    observedData.length = 0;
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe search="bi" enabled resolvers={resolvers} observedData={observedData} />
      </QueryClientProvider>,
    );

    // Every frame after the queryKey change keeps ["Billing cleanup"] while "bi" is in flight.
    expect(view.getByTestId("data").textContent).toBe("Billing cleanup");
    expect(view.getByTestId("placeholder").textContent).toBe("true");
    expect(observedData.every((entry) => entry !== undefined)).toBe(true);

    await act(async () => {
      resolvers.get("bi")?.(["Billing cleanup", "Bills"]);
    });
    await waitFor(() => expect(view.getByTestId("data").textContent).toBe("Billing cleanup,Bills"));
    expect(view.getByTestId("placeholder").textContent).toBe("false");

    // Disabling the search drops the retained entry so a fresh search does not inherit stale hits.
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe search="" enabled={false} resolvers={resolvers} observedData={observedData} />
      </QueryClientProvider>,
    );
    expect(view.getByTestId("data").textContent).toBe("none");
    view.rerender(
      <QueryClientProvider client={client}>
        <Probe search="z" enabled resolvers={resolvers} observedData={observedData} />
      </QueryClientProvider>,
    );
    expect(view.getByTestId("data").textContent).toBe("none");
    expect(view.getByTestId("loading").textContent).toBe("true");
  });
});
