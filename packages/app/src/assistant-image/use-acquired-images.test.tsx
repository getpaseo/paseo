// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RasterImageDimensions } from "./raster-dimensions";
import { useAcquiredImages, type AcquiredImageRequest } from "./use-acquired-images";

function createQueryWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

function makeFakeResponse(init: {
  status?: number;
  contentType?: string | null;
  type?: ResponseType;
}): Response {
  const status = init.status ?? 200;
  const headers = new Headers();
  if (init.contentType) {
    headers.set("content-type", init.contentType);
  }
  const response = new Response(null, { status, headers });
  if (init.type) {
    Object.defineProperty(response, "type", { value: init.type });
  }
  return response;
}

function getEntryStatuses(entries: readonly { status: string }[]): string[] {
  return entries.map((entry) => entry.status);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useAcquiredImages", () => {
  it("never fetches or decodes blocked requests even when their source is an https URL", async () => {
    const readCalls: Array<{ cwd: string; path: string }> = [];
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const measureCalls: string[] = [];

    const client = {
      async readFileConditional(cwd: string, path: string) {
        readCalls.push({ cwd, path });
        throw new Error("should not be called");
      },
    };
    const fetchRemoteImage = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), method: init?.method ?? "GET" });
      return makeFakeResponse({ status: 200, contentType: "image/png" });
    }) as typeof fetch;
    const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
      measureCalls.push(uri);
      return { width: 100, height: 100 };
    };

    const requests: AcquiredImageRequest[] = [
      { kind: "blocked", source: "https://blocked.example.test/image.png" },
      { kind: "blocked", source: "/repo/icon.svg" },
    ];
    const { queryClient, wrapper } = createQueryWrapper();
    const { result } = renderHook(
      () =>
        useAcquiredImages({
          requests,
          client,
          serverId: "srv_1",
          workspaceRoot: "/repo",
          rasterOnly: true,
          measureImage,
          fetchRemoteImage,
        }),
      { wrapper },
    );

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(result.current.map((entry) => ({ source: entry.source, status: entry.status }))).toEqual(
      [
        { source: "https://blocked.example.test/image.png", status: "unavailable" },
        { source: "/repo/icon.svg", status: "unavailable" },
      ],
    );
    expect(readCalls).toEqual([]);
    expect(fetchCalls).toEqual([]);
    expect(measureCalls).toEqual([]);
  });

  it("rejects extensionless remote HTTPS responses with image/svg+xml in rasterOnly mode before decoding", async () => {
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const measureCalls: string[] = [];

    const fetchRemoteImage = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/svg-asset")) {
        return makeFakeResponse({ status: 200, contentType: "image/svg+xml; charset=utf-8" });
      }
      return makeFakeResponse({ status: 200, contentType: "image/png" });
    }) as typeof fetch;

    const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
      measureCalls.push(uri);
      return { width: 320, height: 240 };
    };

    const requests: AcquiredImageRequest[] = [
      {
        kind: "direct",
        source: "https://cdn.example.test/svg-asset",
        url: "https://cdn.example.test/svg-asset",
      },
      {
        kind: "direct",
        source: "https://cdn.example.test/png-asset",
        url: "https://cdn.example.test/png-asset",
      },
    ];

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(
      () =>
        useAcquiredImages({
          requests,
          rasterOnly: true,
          occurrenceKey: "raster-probe:1",
          measureImage,
          fetchRemoteImage,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current[0]?.status).toBe("unavailable");
      expect(result.current[1]?.status).toBe("ready");
    });
    expect(measureCalls).toEqual(["https://cdn.example.test/png-asset"]);
    expect(fetchCalls).toEqual([
      { url: "https://cdn.example.test/svg-asset", method: "HEAD" },
      { url: "https://cdn.example.test/png-asset", method: "HEAD" },
    ]);
  });

  it("falls back from 405 HEAD to Range GET and fails closed on non-OK or opaque responses", async () => {
    const fetchCalls: Array<{ url: string; method: string; range: string | null }> = [];
    const measureCalls: string[] = [];

    const fetchRemoteImage = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const range = new Headers(init?.headers).get("range");
      fetchCalls.push({ url, method, range });

      if (url.endsWith("/no-head-webp")) {
        if (method === "HEAD") return makeFakeResponse({ status: 405 });
        return makeFakeResponse({ status: 206, contentType: "image/webp" });
      }
      if (url.endsWith("/opaque")) {
        return makeFakeResponse({ status: 200, contentType: "image/png", type: "opaque" });
      }
      return makeFakeResponse({ status: 403, contentType: "image/png" });
    }) as typeof fetch;

    const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
      measureCalls.push(uri);
      return { width: 200, height: 100 };
    };

    const requests: AcquiredImageRequest[] = [
      {
        kind: "direct",
        source: "https://cdn.example.test/no-head-webp",
        url: "https://cdn.example.test/no-head-webp",
      },
      {
        kind: "direct",
        source: "https://cdn.example.test/opaque",
        url: "https://cdn.example.test/opaque",
      },
      {
        kind: "direct",
        source: "https://cdn.example.test/forbidden",
        url: "https://cdn.example.test/forbidden",
      },
    ];

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(
      () =>
        useAcquiredImages({
          requests,
          rasterOnly: true,
          occurrenceKey: "raster-fallback:1",
          measureImage,
          fetchRemoteImage,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(getEntryStatuses(result.current)).toEqual(["ready", "unavailable", "unavailable"]);
    });
    expect(fetchCalls).toContainEqual({
      url: "https://cdn.example.test/no-head-webp",
      method: "HEAD",
      range: null,
    });
    expect(fetchCalls).toContainEqual({
      url: "https://cdn.example.test/no-head-webp",
      method: "GET",
      range: "bytes=0-63",
    });
    expect(measureCalls).toEqual(["https://cdn.example.test/no-head-webp"]);
  });

  it("does not seed rasterOnly consumers from an unverified non-rasterOnly decode cache entry", async () => {
    const sharedUrl = "https://cdn.example.test/shared-extensionless-svg";
    const request: AcquiredImageRequest = { kind: "direct", source: sharedUrl, url: sharedUrl };

    const measureImage = async (): Promise<RasterImageDimensions> => ({ width: 120, height: 120 });
    const fetchSvg = (async () =>
      makeFakeResponse({ status: 200, contentType: "image/svg+xml" })) as typeof fetch;

    // 1. A non-rasterOnly consumer (e.g. Markdown) decodes the URL and warms the decoded cache.
    const first = createQueryWrapper();
    const markdownHook = renderHook(
      () =>
        useAcquiredImages({
          requests: [request],
          rasterOnly: false,
          occurrenceKey: "shared-cache:md",
          measureImage,
        }),
      { wrapper: first.wrapper },
    );
    await waitFor(() => expect(markdownHook.result.current[0]?.status).toBe("ready"));
    markdownHook.unmount();

    // 2. A rasterOnly consumer must start pending (not synchronously ready) and settle unavailable.
    const second = createQueryWrapper();
    const observedStatuses: string[] = [];
    const rasterHook = renderHook(
      () => {
        const entries = useAcquiredImages({
          requests: [request],
          rasterOnly: true,
          occurrenceKey: "shared-cache:tool",
          measureImage,
          fetchRemoteImage: fetchSvg,
        });
        observedStatuses.push(entries[0]?.status ?? "missing");
        return entries;
      },
      { wrapper: second.wrapper },
    );
    expect(observedStatuses[0]).toBe("pending");
    await waitFor(() => expect(rasterHook.result.current[0]?.status).toBe("unavailable"));
  });
});
