// @vitest-environment jsdom
import { Image } from "react-native";
import type { ReactNode } from "react";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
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

function createHostFiles() {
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
        size: 4,
        modifiedAt: "2026-11-18T00:00:00.000Z",
        bytes: new Uint8Array([1, 2, 3, 4]),
      };
    },
  };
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
) {
  // No retries: a failed read settles at once. For a host's Markdown this is the state once the
  // retries have run out on a host that is slow to connect.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const rendered = renderHook(
    (props: MarkdownImageContext) => useMarkdownSource(text, props, options),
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

it("skips Image.getSize when acquired file bytes already have valid raster header dimensions", async () => {
  const png = new Uint8Array(45);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(png.buffer);
  view.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 1024, false);
  view.setUint32(20, 1024, false);
  png.set([0x49, 0x45, 0x4e, 0x44], 37);

  const getSizeSpy = vi.spyOn(Image, "getSize");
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

  const { result } = renderMarkdownSource("![Scene](scene.png)", {
    serverId: "srv_png",
    workspaceRoot: "/repo",
    client: files,
  });

  await waitFor(() => expect(result.current.imageSources).toEqual({ "blob:chart": "scene.png" }));
  expect(result.current.markdown).toContain("blob:chart");
  expect(getSizeSpy).not.toHaveBeenCalled();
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
  const png = new Uint8Array(45);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(png.buffer);
  view.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, 640, false);
  view.setUint32(20, 480, false);
  png.set([0x49, 0x45, 0x4e, 0x44], 37);

  const getSizeSpy = vi.spyOn(Image, "getSize");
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
        modifiedAt: "2026-12-27T00:00:00.000Z",
        bytes: png,
      };
    },
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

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
      ),
    { wrapper },
  );
  await waitFor(() =>
    expect(first.result.current.imageSources).toEqual({ "blob:chart": "shots/revisit-sync.png" }),
  );
  expect(files.reads).toHaveLength(1);
  first.unmount();

  // TanStack Query drops unmounted queries (gcTime: 0) so QueryCache stays bounded.
  await waitFor(() =>
    expect(queryClient.getQueryCache().findAll({ queryKey: ["markdownImage"] })).toHaveLength(0),
  );

  // Revisit must resolve synchronously on render #1 with zero pending flash and zero extra renders.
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
      );
      observedMarkdown.push(source.markdown);
      return source;
    },
    { wrapper },
  );

  expect(observedMarkdown[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  expect(observedMarkdown[0]).toContain("blob:chart");
  expect(revisit.result.current.imageSources).toEqual({ "blob:chart": "shots/revisit-sync.png" });
  expect(queryClient.isFetching()).toBe(0);

  await Promise.resolve();
  await Promise.resolve();
  expect(observedMarkdown).toHaveLength(1);
  expect(files.reads).toHaveLength(1);
  expect(getSizeSpy).not.toHaveBeenCalled();
});

it("resolves previously decoded remote https and non-preDecoded local images synchronously on revisit while retrying failed decodes", async () => {
  let failAttempts = 0;
  const getSizeSpy = vi.spyOn(Image, "getSize").mockImplementation((uri, success, failure) => {
    if (uri === "https://example.test/revisit-fail.png" && failAttempts === 0) {
      failAttempts += 1;
      failure?.(new Error("transient network error"));
      return;
    }
    if (uri === "https://example.test/revisit-fail.png") {
      failAttempts += 1;
    }
    success(320, 240);
  });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  // 1. Remote HTTPS image: first visit decodes via Image.getSize.
  const firstHttps = renderHook(
    () =>
      useMarkdownSource(
        "![Remote](https://example.test/revisit-ok.png)",
        {},
        {},
        "agent-https:msg-1",
      ),
    { wrapper },
  );
  await waitFor(() =>
    expect(firstHttps.result.current.markdown).toContain("https://example.test/revisit-ok.png"),
  );
  expect(getSizeSpy).toHaveBeenCalledTimes(1);
  firstHttps.unmount();

  // Revisit resolves synchronously on render #1 without PENDING_MARKDOWN_IMAGE or another Image.getSize.
  const observedHttps: string[] = [];
  renderHook(
    () => {
      const source = useMarkdownSource(
        "![Remote](https://example.test/revisit-ok.png)",
        {},
        {},
        "agent-https:msg-1",
      );
      observedHttps.push(source.markdown);
      return source;
    },
    { wrapper },
  );
  expect(observedHttps[0]).toContain("https://example.test/revisit-ok.png");
  expect(observedHttps[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  await Promise.resolve();
  expect(observedHttps).toHaveLength(1);
  expect(getSizeSpy).toHaveBeenCalledTimes(1);

  // 2. Non-preDecoded local workspace image (non-raster header bytes).
  const files = createHostFiles();
  const firstLocal = renderHook(
    () =>
      useMarkdownSource(
        "![Local](shots/non-predecoded.png)",
        { serverId: "srv_non_predecoded", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-local:msg-1",
      ),
    { wrapper },
  );
  await waitFor(() => expect(firstLocal.result.current.markdown).toContain("blob:chart"));
  const getSizeAfterFirstLocal = getSizeSpy.mock.calls.length;
  firstLocal.unmount();

  const observedLocal: string[] = [];
  renderHook(
    () => {
      const source = useMarkdownSource(
        "![Local](shots/non-predecoded.png)",
        { serverId: "srv_non_predecoded", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-local:msg-1",
      );
      observedLocal.push(source.markdown);
      return source;
    },
    { wrapper },
  );
  expect(observedLocal[0]).toContain("blob:chart");
  expect(observedLocal[0]).not.toContain(PENDING_MARKDOWN_IMAGE);
  await Promise.resolve();
  expect(observedLocal).toHaveLength(1);
  expect(getSizeSpy).toHaveBeenCalledTimes(getSizeAfterFirstLocal);

  // 3. Failed decode is NOT cached and retries on revisit.
  const firstFail = renderHook(
    () =>
      useMarkdownSource(
        "![Retry](https://example.test/revisit-fail.png)",
        {},
        {},
        "agent-fail:msg-1",
      ),
    { wrapper },
  );
  await waitFor(() => expect(firstFail.result.current.markdown).toBe("Retry"));
  firstFail.unmount();

  const secondFail = renderHook(
    () =>
      useMarkdownSource(
        "![Retry](https://example.test/revisit-fail.png)",
        {},
        {},
        "agent-fail:msg-1",
      ),
    { wrapper },
  );
  await waitFor(() =>
    expect(secondFail.result.current.markdown).toContain("https://example.test/revisit-fail.png"),
  );
  expect(failAttempts).toBe(2);
});

it("invalidates on source change, isolates ephemeral mounts, and bounds decoded URL cache growth", async () => {
  const getSizeSpy = vi.spyOn(Image, "getSize").mockImplementation((_uri, success) => {
    success(100, 100);
  });
  const files = createHostFiles();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  // 1. Source change acquires the new image instead of reusing the previous source.
  const dynamic = renderHook(
    ({ text }: { text: string }) =>
      useMarkdownSource(
        text,
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "agent-change:msg-1",
      ),
    { wrapper, initialProps: { text: "![A](shots/a.png)" } },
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
  const eph1 = renderHook(
    () =>
      useMarkdownSource(
        "![Preview](shots/eph.png)",
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "preview:file-1",
        { ephemeral: true },
      ),
    { wrapper },
  );
  await waitFor(() => expect(eph1.result.current.markdown).toContain("blob:chart"));
  eph1.unmount();
  await waitFor(() =>
    expect(queryClient.getQueryCache().findAll({ queryKey: ["markdownImage"] })).toHaveLength(0),
  );

  const eph2 = renderHook(
    () =>
      useMarkdownSource(
        "![Preview](shots/eph.png)",
        { serverId: "srv_change", workspaceRoot: "/synthetic/repo", client: files },
        {},
        "preview:file-1",
        { ephemeral: true },
      ),
    { wrapper },
  );
  await waitFor(() => expect(eph2.result.current.markdown).toContain("blob:chart"));
  expect(files.reads.length).toBe(readsBeforeEphemeral + 2);
  eph2.unmount();

  // 3. Decoded URL cache stays bounded: filling past 256 evicts the oldest entry.
  getSizeSpy.mockClear();
  const totalUrls = 260;
  const manyImagesMarkdown = Array.from(
    { length: totalUrls },
    (_, i) => `![B${i}](https://example.test/bounded-${i}.png)`,
  ).join("\n\n");
  const manyRendered = renderHook(
    () => useMarkdownSource(manyImagesMarkdown, {}, {}, "agent-bound:all"),
    { wrapper },
  );
  await waitFor(() =>
    expect(manyRendered.result.current.markdown).not.toContain(PENDING_MARKDOWN_IMAGE),
  );
  expect(getSizeSpy).toHaveBeenCalledTimes(totalUrls);
  manyRendered.unmount();
  await waitFor(() =>
    expect(queryClient.getQueryCache().findAll({ queryKey: ["markdownImageDecode"] })).toHaveLength(
      0,
    ),
  );

  // Oldest entry (0) was evicted -> remounting must invoke Image.getSize again.
  const oldestRemount = renderHook(
    () => useMarkdownSource("![B0](https://example.test/bounded-0.png)", {}, {}, "agent-bound:0"),
    { wrapper },
  );
  await waitFor(() =>
    expect(oldestRemount.result.current.markdown).toContain("https://example.test/bounded-0.png"),
  );
  expect(getSizeSpy).toHaveBeenCalledTimes(totalUrls + 1);
  oldestRemount.unmount();
});
