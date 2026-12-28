import React, { type ReactNode } from "react";
import { QueriesObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
import { PENDING_MARKDOWN_IMAGE } from "@/components/markdown/source";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { PlanCard } from "@/components/plan-card";
import { QuestionFormCard } from "@/components/question-form-card";
import { FileMarkdownPreview } from "@/file-panels/markdown-preview";
import { i18n } from "@/i18n/i18next";
import type { PendingPermission } from "@/types/shared";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_BASE64), (ch) => ch.charCodeAt(0));

function createMemoryAttachmentStore(): AttachmentStore {
  const bytesById = new Map<string, { bytes: Uint8Array<ArrayBuffer>; mimeType: string }>();
  const objectUrls = new Set<string>();
  return {
    storageType: "web-indexeddb",
    async save(input) {
      const id = input.id ?? `att_${bytesById.size + 1}`;
      const bytes =
        input.source.kind === "bytes" ? new Uint8Array(input.source.bytes) : new Uint8Array();
      bytesById.set(id, { bytes, mimeType: input.mimeType ?? "image/png" });
      return {
        id,
        mimeType: input.mimeType ?? "image/png",
        storageType: "web-indexeddb",
        storageKey: id,
        fileName: input.fileName,
        byteSize: bytes.byteLength,
        createdAt: 1,
      };
    },
    async encodeBase64() {
      return TINY_PNG_BASE64;
    },
    async find(input) {
      const entry = bytesById.get(input.storageKey ?? input.id);
      if (!entry) return null;
      return {
        id: input.id,
        mimeType: entry.mimeType,
        storageType: "web-indexeddb",
        storageKey: input.id,
        fileName: input.fileName,
        byteSize: entry.bytes.byteLength,
        createdAt: 1,
      };
    },
    async readBytes({ attachment }) {
      return bytesById.get(attachment.id)?.bytes ?? TINY_PNG_BYTES;
    },
    async resolvePreviewUrl({ attachment }) {
      const stored = bytesById.get(attachment.id);
      const blob = new Blob([stored?.bytes ?? TINY_PNG_BYTES], {
        type: stored?.mimeType ?? "image/png",
      });
      const url = URL.createObjectURL(blob);
      objectUrls.add(url);
      return url;
    },
    async releasePreviewUrl({ url }) {
      if (objectUrls.has(url)) {
        URL.revokeObjectURL(url);
        objectUrls.delete(url);
      }
    },
    async delete({ attachment }) {
      bytesById.delete(attachment.id);
    },
    async garbageCollect() {},
  };
}

function createTrackingClient() {
  const reads: Array<{ cwd: string; path: string; ifRevision?: string }> = [];
  const fullTransfers: Array<{ cwd: string; path: string; revision: string }> = [];
  let currentRevision = "rev-1";
  let currentBytes: Uint8Array<ArrayBuffer> = new Uint8Array(TINY_PNG_BYTES);
  const client = {
    async readFileConditional(cwd: string, path: string, options?: { ifRevision?: string }) {
      reads.push({
        cwd,
        path,
        ...(options?.ifRevision !== undefined ? { ifRevision: options.ifRevision } : {}),
      });
      if (options?.ifRevision && options.ifRevision === currentRevision) {
        return {
          status: "not_modified" as const,
          kind: "image" as const,
          path,
          mime: "image/png",
          size: currentBytes.byteLength,
          modifiedAt: "2026-12-10T00:00:00.000Z",
          revision: currentRevision,
        };
      }
      fullTransfers.push({ cwd, path, revision: currentRevision });
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: "image/png",
        size: currentBytes.byteLength,
        modifiedAt: "2026-12-10T00:00:00.000Z",
        revision: currentRevision,
        bytes: currentBytes,
      };
    },
  } as unknown as DaemonClient;
  return {
    reads,
    fullTransfers,
    setVersion(revision: string, bytes: Uint8Array<ArrayBuffer>) {
      currentRevision = revision;
      currentBytes = bytes;
    },
    client,
  };
}

async function expectLoadedImage(root: ParentNode, alt: string): Promise<void> {
  await waitFor(() => {
    const img = root.querySelector<HTMLImageElement>(`img[alt="${alt}"]`);
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).not.toBe(PENDING_MARKDOWN_IMAGE);
    expect(img?.getAttribute("src")?.startsWith("blob:")).toBe(true);
    expect(img?.complete).toBe(true);
    expect(img?.naturalWidth).toBeGreaterThan(0);
  });
}

function wrapProviders({
  client,
  serverId,
  workspaceRoot,
  children,
}: {
  client: DaemonClient;
  serverId: string;
  workspaceRoot: string;
  children: ReactNode;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <AssistantFileLinkResolverProvider
        client={client}
        serverId={serverId}
        workspaceRoot={workspaceRoot}
      >
        {children}
      </AssistantFileLinkResolverProvider>
    </QueryClientProvider>
  );
}

const PLAN_OCCURRENCE_CONTEXT = { occurrenceKey: "agent-plan:tool-1", itemTimestampMs: 5_000 };
const QUESTION_TEST_PERMISSION: PendingPermission = {
  key: "perm-q-1",
  agentId: "agent-q-1",
  request: {
    id: "req-q-1",
    provider: "claude",
    name: "AskUserQuestion",
    kind: "question",
    input: {
      questions: [
        {
          header: "Q1",
          question: "Pick one ![Choice](shots/q-shot.png)",
          multiSelect: false,
          options: [{ label: "Option A", description: "Detail" }],
        },
        {
          header: "Q2",
          question: "Confirm",
          multiSelect: false,
          options: [{ label: "Yes" }],
        },
      ],
    },
  },
};
const NOOP_RESPOND = () => undefined;

describe("scoped Markdown occurrence surfaces", () => {
  beforeEach(async () => {
    vi.stubGlobal("React", React);
    await i18n.changeLanguage("en");
    __setAttachmentStoreForTests(createMemoryAttachmentStore());
  });

  afterEach(() => {
    cleanup();
    __setAttachmentStoreForTests(null);
    defaultWorkspaceImageReadCoordinator.clear();
  });

  it("FileMarkdownPreview revalidates via ifRevision on reopen (0 bytes unchanged, fresh bytes when edited)", async () => {
    const tracker = createTrackingClient();
    const element = wrapProviders({
      client: tracker.client,
      serverId: "srv_md_preview",
      workspaceRoot: "/synthetic/repo",
      children: (
        <FileMarkdownPreview
          source={"![Diagram](shots/preview-diagram.png)"}
          filePath="docs/README.md"
          workspaceRoot="/synthetic/repo"
          client={tracker.client}
          serverId="srv_md_preview"
        />
      ),
    });

    const first = render(element);
    await expectLoadedImage(first.container, "Diagram");
    expect(tracker.fullTransfers).toEqual([
      {
        cwd: "/synthetic/repo",
        path: "/synthetic/repo/docs/shots/preview-diagram.png",
        revision: "rev-1",
      },
    ]);
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Unchanged file on reopen -> sends ifRevision, 0 binary transfers.
    const second = render(element);
    await expectLoadedImage(second.container, "Diagram");
    expect(tracker.fullTransfers).toHaveLength(1);
    expect(tracker.reads[1]?.ifRevision).toBe("rev-1");
    second.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Edited image on host -> misses ifRevision and fetches new bytes.
    tracker.setVersion("rev-2", new Uint8Array(TINY_PNG_BYTES));
    const third = render(element);
    await expectLoadedImage(third.container, "Diagram");
    expect(tracker.fullTransfers).toHaveLength(2);
    expect(tracker.reads[2]?.ifRevision).toBe("rev-1");
  });

  it("PlanCard reuses cached images when collapsed, expanded, and remounted", async () => {
    const { reads, client } = createTrackingClient();
    const element = wrapProviders({
      client,
      serverId: "srv_plan_card",
      workspaceRoot: "/synthetic/repo",
      children: (
        <MarkdownOccurrenceContext.Provider value={PLAN_OCCURRENCE_CONTEXT}>
          <PlanCard title="Plan" text={"![PlanShot](shots/plan-shot.png)"} outcome="pending" />
        </MarkdownOccurrenceContext.Provider>
      ),
    });

    const rendered = render(element);
    await expectLoadedImage(rendered.container, "PlanShot");
    expect(reads).toEqual([{ cwd: "/synthetic/repo", path: "shots/plan-shot.png" }]);

    // Collapse then expand PlanCard -> remounts MarkdownRenderer inside PlanCard.
    const toggle = rendered.getByRole("button", { name: "Plan" });
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(rendered.container.querySelector('img[alt="PlanShot"]')).toBeNull();
    });
    fireEvent.click(toggle);
    await expectLoadedImage(rendered.container, "PlanShot");
    expect(reads).toHaveLength(1);
  });

  it("QuestionFormCard reuses cached images across question navigation and remounts", async () => {
    const { reads, client } = createTrackingClient();
    const element = wrapProviders({
      client,
      serverId: "srv_question_card",
      workspaceRoot: "/synthetic/repo",
      children: (
        <QuestionFormCard
          permission={QUESTION_TEST_PERMISSION}
          onRespond={NOOP_RESPOND}
          isResponding={false}
          responseError={null}
        />
      ),
    });

    const rendered = render(element);
    await expectLoadedImage(rendered.container, "Choice");
    expect(reads).toEqual([{ cwd: "/synthetic/repo", path: "shots/q-shot.png" }]);

    // Switch to Q2 then back to Q1 -> remounts Q1 MarkdownRenderer.
    fireEvent.click(rendered.getByTestId("question-form-question-nav-2"));
    await waitFor(() => {
      expect(rendered.container.querySelector('img[alt="Choice"]')).toBeNull();
    });
    fireEvent.click(rendered.getByTestId("question-form-question-nav-1"));
    await expectLoadedImage(rendered.container, "Choice");
    expect(reads).toHaveLength(1);
  });

  it("skips TanStack QueriesObserver setup for image-free MarkdownRenderer messages", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const setQueriesSpy = vi.spyOn(QueriesObserver.prototype, "setQueries");
    try {
      const rendered = render(
        <QueryClientProvider client={queryClient}>
          <MarkdownRenderer
            text={"Hello **world** with `inline` code."}
            occurrenceKey="agent:msg-no-images"
          />
        </QueryClientProvider>,
      );

      expect(rendered.container.textContent).toContain("Hello");
      expect(rendered.container.textContent).toContain("world");
      expect(setQueriesSpy).not.toHaveBeenCalled();
      expect(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.queryKey),
      ).toEqual([]);
    } finally {
      setQueriesSpy.mockRestore();
    }
  });

  it("renders cached images in MarkdownRenderer across remounts without flashing pending", async () => {
    const { reads, client } = createTrackingClient();
    const element = wrapProviders({
      client,
      serverId: "srv_md_revisit",
      workspaceRoot: "/synthetic/repo",
      children: (
        <MarkdownRenderer
          text={"![Shot](shots/revisit-md.png)"}
          serverId="srv_md_revisit"
          workspaceRoot={undefined}
          occurrenceKey="agent:msg-revisit-md"
        />
      ),
    });

    const first = render(element);
    await expectLoadedImage(first.container, "Shot");
    expect(reads).toEqual([{ cwd: "/synthetic/repo", path: "shots/revisit-md.png" }]);
    first.unmount();

    const revisit = render(element);
    const img = revisit.container.querySelector<HTMLImageElement>('img[alt="Shot"]');
    expect(img).not.toBeNull();
    expect(img?.src).not.toBe(PENDING_MARKDOWN_IMAGE);
    expect(img?.src).toMatch(/^blob:/);
    expect(reads).toHaveLength(1);
  });
});
