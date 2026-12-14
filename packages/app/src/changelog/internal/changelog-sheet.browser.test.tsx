import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { ChangelogBody } from "./changelog-sheet";
import type { ChangelogState } from "./changelog-source";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function noop() {}

const CHANGELOG_FIXTURE_STATE: ChangelogState = {
  status: "ready",
  releases: [
    {
      version: "0.19.0",
      date: "2026-12-01",
      highlights:
        "Highlights see #123, [Release](https://paseo.sh/changelog), [Local](/etc/passwd), ![HighlightLocal](/tmp/secret.png)",
      sections: [
        {
          title: "Fixed",
          body: "Section ![SectionLocal](./secret.png) ![SectionUnc](\\\\\\\\host\\\\share\\\\x.png) see #456",
        },
      ],
    },
    {
      version: "0.18.0",
      date: "2026-11-20",
      highlights: "",
      sections: [
        {
          title: "Added",
          body: "Only sections ![DirectSectionLocal](/etc/passwd) [Docs](https://paseo.sh/docs) see #789",
        },
      ],
    },
  ],
};

function createFakeFileReader() {
  const reads: { cwd: string; path: string }[] = [];
  const client = {
    async readFileConditional(cwd: string, path: string) {
      reads.push({ cwd, path });
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: "image/png",
        size: 4,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        bytes: new Uint8Array([1, 2, 3, 4]),
      };
    },
  } as unknown as DaemonClient;
  return { reads, client };
}

async function settleLayout() {
  for (let frame = 0; frame < 2; frame++) {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
}

describe("changelog Markdown safety", () => {
  it("never calls client.readFile and does not link workspace forge shorthand in highlights or sections", async () => {
    const { reads, client: fakeClient } = createFakeFileReader();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <QueryClientProvider client={queryClient}>
          <AssistantFileLinkResolverProvider
            serverId="server-1"
            workspaceRoot="/repo"
            client={fakeClient}
          >
            <ForgeShorthandProvider
              serverId="server-1"
              forge="github"
              remoteUrl="https://github.com/acme/widgets.git"
              forgeWeb={null}
            >
              <ChangelogBody
                state={CHANGELOG_FIXTURE_STATE}
                shownReleases={2}
                onShowMore={noop}
                onRetry={noop}
              />
            </ForgeShorthandProvider>
          </AssistantFileLinkResolverProvider>
        </QueryClientProvider>,
      ),
    );

    await expect.poll(() => container?.textContent).toContain("HighlightLocal");
    await expect.poll(() => container?.textContent).toContain("DirectSectionLocal");
    await settleLayout();

    expect(reads).toEqual([]);

    const links = Array.from(container.querySelectorAll("a")).map((a) => ({
      text: a.textContent,
      href: a.getAttribute("href"),
    }));
    expect(links).toContainEqual(
      expect.objectContaining({ text: "Release", href: "https://paseo.sh/changelog" }),
    );
    expect(links).toContainEqual(
      expect.objectContaining({ text: "Docs", href: "https://paseo.sh/docs" }),
    );
    expect(links.some((l) => l.text === "#123" || l.text === "#789" || l.text === "Local")).toBe(
      false,
    );

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("HighlightLocal");
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("DirectSectionLocal");
  });
});
