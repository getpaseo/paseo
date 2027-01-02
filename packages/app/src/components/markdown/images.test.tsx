// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
import type { RasterImageDimensions } from "@/assistant-image/raster-dimensions";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { useMarkdownSource, type MarkdownImageContext } from "./images";
import { PENDING_MARKDOWN_IMAGE } from "./source";

const memoryStore: AttachmentStore = {
  storageType: "web-indexeddb",
  async save(input) {
    return {
      id: input.id ?? "att_chart",
      mimeType: input.mimeType ?? "image/png",
      storageType: "web-indexeddb",
      storageKey: input.id ?? "att_chart",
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
  async resolvePreviewUrl() {
    return "blob:chart";
  },
  async releasePreviewUrl() {},
  async delete() {},
  async garbageCollect() {},
};

function createValidPngBytes(width = 640, height = 480): Uint8Array {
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

function createHostFiles(bytes: Uint8Array = new Uint8Array([1, 2, 3, 4])) {
  const reads: { cwd: string; path: string }[] = [];
  return {
    reads,
    async readFileConditional(cwd: string, path: string) {
      reads.push({ cwd, path });
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: "image/png",
        size: bytes.byteLength,
        modifiedAt: "2026-11-18T00:00:00.000Z",
        bytes,
      };
    },
  };
}

function createQueryWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

beforeEach(() => {
  __setAttachmentStoreForTests(memoryStore);
});

afterEach(() => {
  cleanup();
  __setAttachmentStoreForTests(null);
  defaultWorkspaceImageReadCoordinator.clear();
  vi.restoreAllMocks();
});

function renderMarkdownSource(
  text: string,
  initialProps: MarkdownImageContext,
  options?: Parameters<typeof useMarkdownSource>[2],
  hookOptions?: Parameters<typeof useMarkdownSource>[4],
) {
  // No retries: a failed read settles at once. For a host's Markdown this is the state once the
  // retries have run out on a host that is slow to connect.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const rendered = renderHook(
    (props: MarkdownImageContext) =>
      useMarkdownSource(text, props, options, undefined, hookOptions),
    {
      wrapper,
      initialProps,
    },
  );
  return { ...rendered, queryClient };
}

it("waits for the host's client before reading a workspace image", async () => {
  const context = { serverId: "srv_test", workspaceRoot: "/repo" };
  const { result, rerender, queryClient } = renderMarkdownSource("![Chart](chart.png)", {
    ...context,
    client: null,
  });

  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
    expect(result.current.markdown.replace(PENDING_MARKDOWN_IMAGE, "pending")).toBe(
      "![Chart](<pending>)",
    );
  });

  const files = createHostFiles();
  rerender({ ...context, client: files });

  await waitFor(() => expect(result.current.imageSources).toEqual({ "blob:chart": "chart.png" }));
  expect(files.reads).toEqual([{ cwd: "/repo", path: "chart.png" }]);
});

it("shows the alt text of a file image in Markdown that belongs to no host", async () => {
  const { result } = renderMarkdownSource("![Chart](/tmp/chart.png)", {});

  await waitFor(() =>
    expect(result.current.markdown.replace(PENDING_MARKDOWN_IMAGE, "pending")).toBe("Chart"),
  );
});

it("never calls client.readFile when destinations are restricted to https", async () => {
  const files = createHostFiles();
  const { result, queryClient } = renderMarkdownSource(
    "![Local](/etc/passwd) ![Relative](chart.png) ![Unc](\\\\\\\\host\\\\share\\\\x.png) ![RemoteFile](file://host/share/x.png)",
    { serverId: "srv_test", workspaceRoot: "/repo", client: files },
    { destinations: "https" },
  );

  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
    expect(result.current.markdown).toBe("Local Relative Unc RemoteFile");
  });
  expect(files.reads).toEqual([]);
});

it("never calls client.readFile for UNC, remote file URI, or Windows device paths in host Markdown", async () => {
  const files = createHostFiles();
  const { result, queryClient } = renderMarkdownSource(
    "![Unc](\\\\\\\\host\\\\share\\\\x.png) ![SlashUnc](//host/share/x.png) ![Remote](file://host/share/x.png) ![Pipe](\\\\\\\\.\\\\pipe\\\\foo)",
    { serverId: "srv_test", workspaceRoot: "C:/repo", client: files },
  );

  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
    expect(result.current.markdown).toBe("Unc SlashUnc Remote Pipe");
  });
  expect(files.reads).toEqual([]);
});

it("skips measureImage when acquired file bytes already have valid raster header dimensions", async () => {
  const png = new Uint8Array(45);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(png.buffer);
  view.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 1024, false);
  view.setUint32(20, 1024, false);
  png.set([0x49, 0x45, 0x4e, 0x44], 37);

  const measureCalls: string[] = [];
  const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
    measureCalls.push(uri);
    return { width: 1024, height: 1024 };
  };
  const files = {
    reads: [] as Array<{ cwd: string; path: string }>,
    async readFileConditional(cwd: string, path: string) {
      this.reads.push({ cwd, path });
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: "image/png",
        size: png.byteLength,
        modifiedAt: "2026-12-09T00:00:00.000Z",
        bytes: png,
      };
    },
  };

  const { result } = renderMarkdownSource(
    "![Scene](scene.png)",
    {
      serverId: "srv_png",
      workspaceRoot: "/repo",
      client: files,
    },
    undefined,
    { measureImage },
  );

  await waitFor(() => expect(result.current.imageSources).toEqual({ "blob:chart": "scene.png" }));
  expect(result.current.markdown).toContain("blob:chart");
  expect(measureCalls).toEqual([]);
});

it("does not let unscoped ephemeral mounts evict stable occurrenceKey entries from the 200-entry urls cache", async () => {
  const files = createHostFiles();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  // 1. Acquire 25 images with stable occurrenceKeys.
  const stableMounts = Array.from({ length: 25 }, (_, i) => {
    const num = String(i + 1).padStart(2, "0");
    return renderHook(
      () =>
        useMarkdownSource(
          `![Shot ${num}](shots/chat-${num}.png)`,
          {
            serverId: "srv_lru_isolation",
            workspaceRoot: "/synthetic/repo",
            client: files,
            itemTimestampMs: 1_000 + i * 100,
          },
          {},
          `agent-chat:msg-${num}`,
        ),
      { wrapper },
    );
  });
  await waitFor(() =>
    expect(stableMounts.every((m) => Object.keys(m.result.current.imageSources).length === 1)).toBe(
      true,
    ),
  );
  expect(files.reads).toHaveLength(25);
  stableMounts.forEach((m) => m.unmount());

  // 2. Mount and unmount an unscoped ephemeral caller 210 times (exceeding urls capacity 200).
  for (let wave = 0; wave < 7; wave += 1) {
    const batch = Array.from({ length: 30 }, () =>
      renderHook(
        () =>
          useMarkdownSource("![Temp](shots/unscoped.png)", {
            serverId: "srv_lru_isolation",
            workspaceRoot: "/synthetic/repo",
            client: files,
          }),
        { wrapper },
      ),
    );
    await waitFor(() =>
      expect(batch.every((m) => Object.keys(m.result.current.imageSources).length === 1)).toBe(
        true,
      ),
    );
    batch.forEach((m) => m.unmount());
  }
  const readsAfterUnscoped = files.reads.length;

  // Clear coordinator snapshots so ONLY the 200-entry urls cache can satisfy the remount.
  defaultWorkspaceImageReadCoordinator.clear();

  // 3. Remounting the first chat image must still hit urls with ZERO new network reads (not evicted!).
  const remount = renderHook(
    () =>
      useMarkdownSource(
        "![Shot 01](shots/chat-01.png)",
        {
          serverId: "srv_lru_isolation",
          workspaceRoot: "/synthetic/repo",
          client: files,
          itemTimestampMs: 1_000,
        },
        {},
        "agent-chat:msg-01",
      ),
    { wrapper },
  );
  await waitFor(() => expect(Object.keys(remount.result.current.imageSources)).toHaveLength(1));
  expect(files.reads).toHaveLength(readsAfterUnscoped);
});

it("seeds coordinator snapshots when a live-streamed message completes so older history hits cache", async () => {
  const files = createHostFiles();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  const live = renderHook(
    ({ itemTimestampMs }: { itemTimestampMs: number | undefined }) =>
      useMarkdownSource(
        "![Live](shots/live-seed.png)",
        {
          serverId: "srv_live_seed",
          workspaceRoot: "/synthetic/repo",
          client: files,
          itemTimestampMs,
        },
        {},
        "agent-live:msg-live",
      ),
    { wrapper, initialProps: { itemTimestampMs: undefined as number | undefined } },
  );
  await waitFor(() => expect(Object.keys(live.result.current.imageSources)).toHaveLength(1));
  expect(files.reads).toHaveLength(1);

  // Live message finishes streaming and receives its daemon timestamp.
  live.rerender({ itemTimestampMs: 10_000 });

  // Older message referencing the same path must reuse the seeded snapshot without reading again.
  const older = renderHook(
    () =>
      useMarkdownSource(
        "![Live](shots/live-seed.png)",
        {
          serverId: "srv_live_seed",
          workspaceRoot: "/synthetic/repo",
          client: files,
          itemTimestampMs: 5_000,
        },
        {},
        "agent-live:msg-older",
      ),
    { wrapper },
  );
  await waitFor(() => expect(Object.keys(older.result.current.imageSources)).toHaveLength(1));
  expect(files.reads).toHaveLength(1);
});

it("resolves cached stable workspace images synchronously on revisit without flashing pending or re-fetching", async () => {
  const measureCalls: string[] = [];
  const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
    measureCalls.push(uri);
    return { width: 640, height: 480 };
  };
  const files = createHostFiles(createValidPngBytes(640, 480));
  const firstClient = createQueryWrapper();

  // First visit acquires and caches in `urls`.
  const first = renderHook(
    () =>
      useMarkdownSource(
        "![Chart](shots/revisit-sync.png)",
        {
          serverId: "srv_revisit_sync",
          workspaceRoot: "/synthetic/repo",
          client: files,
          itemTimestampMs: 1_000,
        },
        {},
        "agent-revisit:msg-1",
        { measureImage },
      ),
    { wrapper: firstClient.wrapper },
  );
  await waitFor(() =>
    expect(first.result.current.imageSources).toEqual({ "blob:chart": "shots/revisit-sync.png" }),
  );
  expect(files.reads).toHaveLength(1);
  first.unmount();

  // TanStack Query drops unmounted queries (gcTime: 0) so QueryCache stays bounded.
  await waitFor(() =>
    expect(
      firstClient.queryClient.getQueryCache().findAll({ queryKey: ["markdownImage"] }),
    ).toHaveLength(0),
  );

  // Revisit with a fresh QueryClient must resolve synchronously on render #1 from the bounded
  // acquisition cache with zero pending flash and zero network/decode activity.
  const revisitClient = createQueryWrapper();
  const observedMarkdown: string[] = [];
  const revisit = renderHook(
    () => {
      const source = useMarkdownSource(
        "![Chart](shots/revisit-sync.png)",
        {
          serverId: "srv_revisit_sync",
          workspaceRoot: "/synthetic/repo",
          client: files,
          itemTimestampMs: 1_000,
        },
        {},
        "agent-revisit:msg-1",
        { measureImage },
      );
      observedMarkdown.push(source.markdown);
      return source;
    },
    { wrapper: revisitClient.wrapper },
  );

  expect(observedMarkdown[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  expect(observedMarkdown[0]).toContain("blob:chart");
  expect(revisit.result.current.imageSources).toEqual({ "blob:chart": "shots/revisit-sync.png" });
  expect(revisitClient.queryClient.isFetching()).toBe(0);
  expect(observedMarkdown).toHaveLength(1);
  expect(files.reads).toHaveLength(1);
  expect(measureCalls).toEqual([]);
  revisit.unmount();
});

it("resolves cached remote and local images synchronously on revisit while expiring dead remote URLs and retrying failed decodes", async () => {
  let failAttempts = 0;
  let signedUrlExpired = false;
  const measureCalls: string[] = [];
  const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
    measureCalls.push(uri);
    if (uri === "https://example.test/revisit-fail.png" && failAttempts === 0) {
      failAttempts += 1;
      throw new Error("transient network error");
    }
    if (uri === "https://example.test/revisit-fail.png") {
      failAttempts += 1;
    }
    if (uri === "https://example.test/signed-expiring.png" && signedUrlExpired) {
      throw new Error("403 expired signed URL");
    }
    return { width: 320, height: 240 };
  };

  // 1. Valid remote HTTPS image: first visit decodes via measureImage.
  const firstHttpsClient = createQueryWrapper();
  const firstHttps = renderHook(
    () =>
      useMarkdownSource(
        "![Remote](https://example.test/revisit-ok.png)",
        {},
        {},
        "agent-https:msg-1",
        { measureImage },
      ),
    { wrapper: firstHttpsClient.wrapper },
  );
  await waitFor(() =>
    expect(firstHttps.result.current.markdown).toContain("https://example.test/revisit-ok.png"),
  );
  expect(measureCalls).toHaveLength(1);
  firstHttps.unmount();

  // Revisit with a fresh QueryClient renders synchronously on render #1 (no pending flash)
  // while revalidating in the background without mutating the rendered markdown.
  const revisitHttpsClient = createQueryWrapper();
  const observedHttps: string[] = [];
  const revisitHttps = renderHook(
    () => {
      const source = useMarkdownSource(
        "![Remote](https://example.test/revisit-ok.png)",
        {},
        {},
        "agent-https:msg-1",
        { measureImage },
      );
      observedHttps.push(source.markdown);
      return source;
    },
    { wrapper: revisitHttpsClient.wrapper },
  );
  expect(observedHttps[0]).toContain("https://example.test/revisit-ok.png");
  expect(observedHttps[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  await waitFor(() => expect(measureCalls).toHaveLength(2));
  await waitFor(() => expect(revisitHttpsClient.queryClient.isFetching()).toBe(0));
  expect(new Set(observedHttps)).toEqual(new Set([observedHttps[0]]));
  revisitHttps.unmount();

  // 2. Expired signed remote HTTPS URL: background revalidation failure restores alt text
  // and evicts the URL so subsequent visits no longer seed it as decoded.
  const signedFirstClient = createQueryWrapper();
  const signedFirst = renderHook(
    () =>
      useMarkdownSource(
        "![Signed](https://example.test/signed-expiring.png)",
        {},
        {},
        "agent-signed:msg-1",
        { measureImage },
      ),
    { wrapper: signedFirstClient.wrapper },
  );
  await waitFor(() =>
    expect(signedFirst.result.current.markdown).toContain(
      "https://example.test/signed-expiring.png",
    ),
  );
  signedFirst.unmount();

  signedUrlExpired = true;
  const signedExpiredClient = createQueryWrapper();
  const signedExpired = renderHook(
    () =>
      useMarkdownSource(
        "![Signed](https://example.test/signed-expiring.png)",
        {},
        {},
        "agent-signed:msg-1",
        { measureImage },
      ),
    { wrapper: signedExpiredClient.wrapper },
  );
  await waitFor(() => expect(signedExpired.result.current.markdown).toBe("Signed"));
  signedExpired.unmount();

  const signedAfterEvictClient = createQueryWrapper();
  const observedAfterEvict: string[] = [];
  const signedAfterEvict = renderHook(
    () => {
      const source = useMarkdownSource(
        "![Signed](https://example.test/signed-expiring.png)",
        {},
        {},
        "agent-signed:msg-1",
        { measureImage },
      );
      observedAfterEvict.push(source.markdown);
      return source;
    },
    { wrapper: signedAfterEvictClient.wrapper },
  );
  expect(observedAfterEvict[0]).toContain(PENDING_MARKDOWN_IMAGE);
  await waitFor(() => expect(signedAfterEvict.result.current.markdown).toBe("Signed"));
  signedAfterEvict.unmount();

  // 3. Non-preDecoded local workspace image (non-raster header bytes).
  const files = createHostFiles();
  const firstLocalClient = createQueryWrapper();
  const firstLocal = renderHook(
    () =>
      useMarkdownSource(
        "![Local](shots/non-predecoded.png)",
        { serverId: "srv_non_predecoded", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-local:msg-1",
        { measureImage },
      ),
    { wrapper: firstLocalClient.wrapper },
  );
  await waitFor(() => expect(firstLocal.result.current.markdown).toContain("blob:chart"));
  const measureCountAfterFirstLocal = measureCalls.length;
  firstLocal.unmount();

  const revisitLocalClient = createQueryWrapper();
  const observedLocal: string[] = [];
  const revisitLocal = renderHook(
    () => {
      const source = useMarkdownSource(
        "![Local](shots/non-predecoded.png)",
        { serverId: "srv_non_predecoded", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-local:msg-1",
        { measureImage },
      );
      observedLocal.push(source.markdown);
      return source;
    },
    { wrapper: revisitLocalClient.wrapper },
  );
  expect(observedLocal[0]).toContain("blob:chart");
  expect(observedLocal[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  expect(revisitLocalClient.queryClient.isFetching()).toBe(0);
  expect(observedLocal).toHaveLength(1);
  expect(measureCalls).toHaveLength(measureCountAfterFirstLocal);
  revisitLocal.unmount();

  // 4. Failed initial decode is NOT cached and retries on revisit.
  const firstFailClient = createQueryWrapper();
  const firstFail = renderHook(
    () =>
      useMarkdownSource(
        "![Retry](https://example.test/revisit-fail.png)",
        {},
        {},
        "agent-fail:msg-1",
        { measureImage },
      ),
    { wrapper: firstFailClient.wrapper },
  );
  await waitFor(() => expect(firstFail.result.current.markdown).toBe("Retry"));
  firstFail.unmount();

  const secondFailClient = createQueryWrapper();
  const secondFail = renderHook(
    () =>
      useMarkdownSource(
        "![Retry](https://example.test/revisit-fail.png)",
        {},
        {},
        "agent-fail:msg-1",
        { measureImage },
      ),
    { wrapper: secondFailClient.wrapper },
  );
  await waitFor(() =>
    expect(secondFail.result.current.markdown).toContain("https://example.test/revisit-fail.png"),
  );
  expect(failAttempts).toBe(2);
  secondFail.unmount();
});

it("invalidates on source change, isolates ephemeral mounts, and bounds decoded URL cache growth", async () => {
  const measureCalls: string[] = [];
  const measureImage = async (uri: string): Promise<RasterImageDimensions> => {
    measureCalls.push(uri);
    return { width: 100, height: 100 };
  };
  const files = createHostFiles();

  // 1. Source change acquires the new image instead of reusing the previous source.
  const changeClient = createQueryWrapper();
  const dynamic = renderHook(
    ({ text }: { text: string }) =>
      useMarkdownSource(
        text,
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-change:msg-1",
        { measureImage },
      ),
    { wrapper: changeClient.wrapper, initialProps: { text: "![A](shots/a.png)" } },
  );
  await waitFor(() =>
    expect(dynamic.result.current.imageSources).toEqual({ "blob:chart": "shots/a.png" }),
  );
  dynamic.rerender({ text: "![B](shots/b.png)" });
  await waitFor(() =>
    expect(dynamic.result.current.imageSources).toEqual({ "blob:chart": "shots/b.png" }),
  );
  expect(files.reads).toEqual([
    { cwd: "/synthetic/repo", path: "shots/a.png" },
    { cwd: "/synthetic/repo", path: "shots/b.png" },
  ]);
  dynamic.unmount();

  // 2. Ephemeral mounts still evict on unmount and re-acquire on reopen.
  const readsBeforeEphemeral = files.reads.length;
  const eph1Client = createQueryWrapper();
  const eph1 = renderHook(
    () =>
      useMarkdownSource(
        "![Preview](shots/eph.png)",
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "preview:file-1",
        { ephemeral: true, measureImage },
      ),
    { wrapper: eph1Client.wrapper },
  );
  await waitFor(() => expect(eph1.result.current.markdown).toContain("blob:chart"));
  eph1.unmount();
  await waitFor(() =>
    expect(
      eph1Client.queryClient.getQueryCache().findAll({ queryKey: ["markdownImage"] }),
    ).toHaveLength(0),
  );

  const eph2Client = createQueryWrapper();
  const eph2 = renderHook(
    () =>
      useMarkdownSource(
        "![Preview](shots/eph.png)",
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "preview:file-1",
        { ephemeral: true, measureImage },
      ),
    { wrapper: eph2Client.wrapper },
  );
  await waitFor(() => expect(eph2.result.current.markdown).toContain("blob:chart"));
  expect(files.reads.length).toBe(readsBeforeEphemeral + 2);
  eph2.unmount();

  // 3. Decoded URL cache stays bounded: recent entries hit synchronously while filling past 256
  // evicts the oldest entry.
  measureCalls.length = 0;
  const totalUrls = 260;
  const manyImagesMarkdown = Array.from(
    { length: totalUrls },
    (_, i) => `![B${i}](https://example.test/bounded-${i}.png)`,
  ).join("\n\n");
  const manyClient = createQueryWrapper();
  const manyRendered = renderHook(
    () => useMarkdownSource(manyImagesMarkdown, {}, {}, "agent-bound:all", { measureImage }),
    { wrapper: manyClient.wrapper },
  );
  await waitFor(() =>
    expect(manyRendered.result.current.markdown).not.toContain(PENDING_MARKDOWN_IMAGE),
  );
  expect(measureCalls).toHaveLength(totalUrls);
  manyRendered.unmount();

  // Most recent entry (259) is still cached -> fresh QueryClient renders synchronously on render #1.
  const recentClient = createQueryWrapper();
  const observedRecent: string[] = [];
  const recentRemount = renderHook(
    () => {
      const source = useMarkdownSource(
        "![B259](https://example.test/bounded-259.png)",
        {},
        {},
        "agent-bound:259",
        { measureImage },
      );
      observedRecent.push(source.markdown);
      return source;
    },
    { wrapper: recentClient.wrapper },
  );
  expect(observedRecent[0]).toContain("https://example.test/bounded-259.png");
  expect(observedRecent[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  await waitFor(() => expect(recentClient.queryClient.isFetching()).toBe(0));
  recentRemount.unmount();

  // Oldest entry (0) was evicted -> fresh QueryClient starts pending on render #1 before decoding.
  const oldestClient = createQueryWrapper();
  const observedOldest: string[] = [];
  const oldestRemount = renderHook(
    () => {
      const source = useMarkdownSource(
        "![B0](https://example.test/bounded-0.png)",
        {},
        {},
        "agent-bound:0",
        { measureImage },
      );
      observedOldest.push(source.markdown);
      return source;
    },
    { wrapper: oldestClient.wrapper },
  );
  expect(observedOldest[0]).toContain(PENDING_MARKDOWN_IMAGE);
  await waitFor(() =>
    expect(oldestRemount.result.current.markdown).toContain("https://example.test/bounded-0.png"),
  );
  oldestRemount.unmount();
});
