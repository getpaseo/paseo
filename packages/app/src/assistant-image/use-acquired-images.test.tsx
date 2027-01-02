// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import type { RasterImageDimensions } from "./raster-dimensions";
import { useAcquiredImages, type AcquiredImageRequest } from "./use-acquired-images";

function createQueryWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

function createValidPngBytes(width = 320, height = 240): Uint8Array {
  const png = new Uint8Array(45);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(png.buffer);
  view.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  png.set([0x49, 0x45, 0x4e, 0x44], 37);
  return png;
}

function makeFakeResponse(init: {
  status?: number;
  contentType?: string | null;
  body?: Uint8Array | string | null;
  type?: ResponseType;
}): Response {
  const status = init.status ?? 200;
  const headers = new Headers();
  if (init.contentType) {
    headers.set("content-type", init.contentType);
  }
  const payload =
    init.body instanceof Uint8Array ? new Uint8Array(init.body).buffer : (init.body ?? null);
  const response = new Response(payload, { status, headers });
  if (init.type) {
    Object.defineProperty(response, "type", { value: init.type });
  }
  return response;
}

function getEntryStatuses(entries: readonly { status: string }[]): string[] {
  return entries.map((entry) => entry.status);
}

let savedCount = 0;
const releasedPreviewUrls: string[] = [];

const memoryStore: AttachmentStore = {
  storageType: "web-indexeddb",
  async save(input) {
    savedCount += 1;
    const id = input.id ?? `att_remote_${savedCount}`;
    return {
      id,
      mimeType: input.mimeType ?? "image/png",
      storageType: "web-indexeddb",
      storageKey: id,
      fileName: input.fileName,
      createdAt: 1,
    };
  },
  async encodeBase64() {
    return "";
  },
  async readBytes() {
    return new Uint8Array();
  },
  async resolvePreviewUrl({ attachment }) {
    return `blob:verified/${attachment.id}`;
  },
  async releasePreviewUrl({ url }) {
    releasedPreviewUrls.push(url);
  },
  async delete() {},
  async garbageCollect() {},
};

beforeEach(() => {
  savedCount = 0;
  releasedPreviewUrls.length = 0;
  __setAttachmentStoreForTests(memoryStore);
});

afterEach(() => {
  cleanup();
  __setAttachmentStoreForTests(null);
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
      return makeFakeResponse({
        status: 200,
        contentType: "image/png",
        body: createValidPngBytes(),
      });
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

  it("acquires signed GET-only HTTPS rasters via a single GET and serves the verified local preview URL", async () => {
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const measureCalls: string[] = [];

    const fetchRemoteImage = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method });
      // Signed URLs (e.g. S3/R2/GCS) commonly reject HEAD with 403 while permitting GET.
      if (method !== "GET") {
        return makeFakeResponse({ status: 403 });
      }
      if (url.endsWith("/svg-header")) {
        return makeFakeResponse({
          status: 200,
          contentType: "image/svg+xml; charset=utf-8",
          body: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        });
      }
      if (url.endsWith("/spoofed-svg")) {
        return makeFakeResponse({
          status: 200,
          contentType: "image/png",
          body: '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>',
        });
      }
      if (url.endsWith("/opaque")) {
        return makeFakeResponse({
          status: 200,
          contentType: "image/png",
          body: createValidPngBytes(),
          type: "opaque",
        });
      }
      return makeFakeResponse({
        status: 200,
        contentType: "image/png",
        body: createValidPngBytes(480, 320),
      });
    }) as typeof fetch;

    const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
      measureCalls.push(uri);
      return { width: 480, height: 320 };
    };

    const requests: AcquiredImageRequest[] = [
      {
        kind: "direct",
        source: "https://signed.example.test/asset?sig=abc",
        url: "https://signed.example.test/asset?sig=abc",
      },
      {
        kind: "direct",
        source: "https://signed.example.test/svg-header",
        url: "https://signed.example.test/svg-header",
      },
      {
        kind: "direct",
        source: "https://signed.example.test/spoofed-svg",
        url: "https://signed.example.test/spoofed-svg",
      },
      {
        kind: "direct",
        source: "https://signed.example.test/opaque",
        url: "https://signed.example.test/opaque",
      },
    ];

    const { wrapper } = createQueryWrapper();
    const { result } = renderHook(
      () =>
        useAcquiredImages({
          requests,
          rasterOnly: true,
          occurrenceKey: "signed-get:1",
          measureImage,
          fetchRemoteImage,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(getEntryStatuses(result.current)).toEqual([
        "ready",
        "unavailable",
        "unavailable",
        "unavailable",
      ]);
    });
    // Every request used a single GET (zero HEAD probes).
    expect(fetchCalls.every((call) => call.method === "GET")).toBe(true);
    expect(fetchCalls).toHaveLength(4);
    // Verified PNG renders from the local persisted blob URL, never the raw remote URL.
    expect(result.current[0]?.uri?.startsWith("blob:verified/")).toBe(true);
    expect(result.current[0]?.attachment?.mimeType).toBe("image/png");
    expect(result.current[0]?.dimensions).toEqual({ width: 480, height: 320 });
    // Rejected entries never expose a display URL or reach measureImage.
    expect(result.current[1]?.uri).toBeUndefined();
    expect(result.current[2]?.uri).toBeUndefined();
    expect(result.current[3]?.uri).toBeUndefined();
    expect(measureCalls).toEqual([]);
  });

  it("revalidates on reopen and rejects when the same URL switches from PNG to SVG or after a Markdown decode", async () => {
    const sharedUrl = "https://cdn.example.test/mutable-asset";
    const request: AcquiredImageRequest = { kind: "direct", source: sharedUrl, url: sharedUrl };
    let mode: "png" | "svg" = "png";

    const fetchRemoteImage = (async () => {
      if (mode === "png") {
        return makeFakeResponse({
          status: 200,
          contentType: "image/png",
          body: createValidPngBytes(200, 150),
        });
      }
      return makeFakeResponse({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    }) as typeof fetch;

    const measureImage = async (): Promise<RasterImageDimensions> => ({ width: 200, height: 150 });

    // 1. First rasterOnly open succeeds with PNG and produces a local verified preview URL.
    const first = createQueryWrapper();
    const firstHook = renderHook(
      () =>
        useAcquiredImages({
          requests: [request],
          rasterOnly: true,
          occurrenceKey: "mutable:tool",
          measureImage,
          fetchRemoteImage,
        }),
      { wrapper: first.wrapper },
    );
    await waitFor(() => expect(firstHook.result.current[0]?.status).toBe("ready"));
    const firstBlobUrl = firstHook.result.current[0]?.uri;
    expect(firstBlobUrl?.startsWith("blob:verified/")).toBe(true);
    firstHook.unmount();

    // Unmounting evicts and releases the ephemeral local preview URL.
    await waitFor(() => expect(releasedPreviewUrls).toContain(firstBlobUrl));

    // 2. An unrestricted Markdown consumer decodes the same URL into decodedImageDimensions.
    const mdWrapper = createQueryWrapper();
    const mdHook = renderHook(
      () =>
        useAcquiredImages({
          requests: [request],
          rasterOnly: false,
          occurrenceKey: "mutable:md",
          measureImage,
        }),
      { wrapper: mdWrapper.wrapper },
    );
    await waitFor(() => expect(mdHook.result.current[0]?.status).toBe("ready"));
    mdHook.unmount();

    // 3. The endpoint now serves SVG. Reopening the rasterOnly consumer must start pending (never
    // flashing ready from prior caches) and settle unavailable without rendering SVG.
    mode = "svg";
    const second = createQueryWrapper();
    const observedStatuses: string[] = [];
    const secondHook = renderHook(
      () => {
        const entries = useAcquiredImages({
          requests: [request],
          rasterOnly: true,
          occurrenceKey: "mutable:tool",
          measureImage,
          fetchRemoteImage,
        });
        observedStatuses.push(entries[0]?.status ?? "missing");
        return entries;
      },
      { wrapper: second.wrapper },
    );
    expect(observedStatuses[0]).toBe("pending");
    await waitFor(() => expect(secondHook.result.current[0]?.status).toBe("unavailable"));
    expect(secondHook.result.current[0]?.uri).toBeUndefined();
  });
});
