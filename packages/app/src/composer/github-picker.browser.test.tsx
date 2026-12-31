import { BUILTIN_CLIENT_FORGE_HOST } from "@/git/client-forge-registry";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { View } from "react-native";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import type { ForgeSearchItem, ForgeSearchResponse } from "@getpaseo/protocol/messages";
import type { UserComposerAttachment } from "@/attachments/types";
import { Button } from "@/components/ui/button";
import { toggleForgeAttachmentFromPicker } from "@/composer/actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { getForgePresentation } from "@/git/forge";
import { useForgeSearchQuery, type ForgeSearchClient } from "@/git/use-forge-search-query";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { ComposerGithubPicker } from "./github-picker";

const FORGE_ITEMS: ForgeSearchItem[] = [
  {
    kind: "issue",
    number: 17,
    title: "Fix focus outline",
    url: "https://github.com/acme/paseo/issues/17",
    state: "open",
    body: null,
    labels: [],
    baseRefName: null,
    headRefName: null,
  },
  {
    kind: "change_request",
    number: 42,
    title: "Wire combobox enter activation",
    url: "https://github.com/acme/paseo/pull/42",
    state: "open",
    body: null,
    labels: [],
    baseRefName: "main",
    headRefName: "fix/combobox-enter",
  },
];

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function ignoreRemovedAttachment(): void {}

function PickerHarness({ onToggleItem }: { onToggleItem: (item: ForgeSearchItem) => void }) {
  const anchorRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<UserComposerAttachment[]>([]);
  const handleOpen = useCallback(() => setOpen(true), []);
  const handleToggle = useCallback(
    (item: ForgeSearchItem) => {
      onToggleItem(item);
      setSelected((prev) =>
        toggleForgeAttachmentFromPicker({
          current: prev,
          item,
          markForgeAttachmentRemoved: ignoreRemovedAttachment,
        }),
      );
      setOpen(false);
    },
    [onToggleItem],
  );

  return (
    <View ref={anchorRef}>
      <Button testID="open-github-picker" onPress={handleOpen}>
        Attach GitHub
      </Button>
      <ComposerGithubPicker
        clientForgeHost={BUILTIN_CLIENT_FORGE_HOST}
        items={FORGE_ITEMS}
        searchQuery={query}
        emptyText="No results"
        selectedAttachments={selected}
        open={open}
        anchorRef={anchorRef}
        changeRequestContext={
          getForgePresentation("github", BUILTIN_CLIENT_FORGE_HOST).changeRequestContext
        }
        onOpenChange={setOpen}
        onSearchQueryChange={setQuery}
        onToggleItem={handleToggle}
      />
    </View>
  );
}

const toggledItems: ForgeSearchItem[] = [];

function recordToggle(item: ForgeSearchItem): void {
  toggledItems.push(item);
}

const EMPTY_FORGE_ITEMS: ForgeSearchItem[] = [];

function createControlledForgeClient() {
  const pending = new Map<
    string,
    {
      resolve: (payload: ForgeSearchResponse["payload"]) => void;
    }
  >();
  const client: ForgeSearchClient = {
    searchForge: (options) =>
      new Promise<ForgeSearchResponse["payload"]>((resolve) => {
        pending.set(options.query, { resolve });
      }),
  };
  const resolveQuery = (query: string, items: ForgeSearchItem[]) => {
    const entry = pending.get(query);
    if (!entry) {
      throw new Error(`Expected pending forge search for query "${query}"`);
    }
    pending.delete(query);
    entry.resolve({
      items,
      authState: "authenticated",
      error: null,
      requestId: `req-${query}`,
    });
  };
  return { client, hasQuery: (query: string) => pending.has(query), resolveQuery };
}

function QueryBackedPickerHarness({
  client,
  onToggleItem,
}: {
  client: ForgeSearchClient;
  onToggleItem: (item: ForgeSearchItem) => void;
}) {
  const anchorRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<UserComposerAttachment[]>([]);
  const searchQuery = useForgeSearchQuery({
    client,
    serverId: "srv-test",
    cwd: "/repo",
    query: query.trim(),
    supportsForgeSearch: true,
    enabled: open,
  });
  const items = searchQuery.isPlaceholderData
    ? EMPTY_FORGE_ITEMS
    : (searchQuery.data?.items ?? EMPTY_FORGE_ITEMS);
  const emptyText = searchQuery.isFetching ? "Searching…" : "No matching issues or PRs";
  const handleOpen = useCallback(() => setOpen(true), []);
  const handleToggle = useCallback(
    (item: ForgeSearchItem) => {
      onToggleItem(item);
      setSelected((prev) =>
        toggleForgeAttachmentFromPicker({
          current: prev,
          item,
          markForgeAttachmentRemoved: ignoreRemovedAttachment,
        }),
      );
      setOpen(false);
    },
    [onToggleItem],
  );
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setQuery("");
    }
  }, []);
  const context = useMemo(
    () => getForgePresentation("github", BUILTIN_CLIENT_FORGE_HOST).changeRequestContext,
    [],
  );

  return (
    <View ref={anchorRef}>
      <Button testID="open-github-picker" onPress={handleOpen}>
        Attach GitHub
      </Button>
      <ComposerGithubPicker
        clientForgeHost={BUILTIN_CLIENT_FORGE_HOST}
        items={items}
        searchQuery={query}
        searchPending={searchQuery.isPlaceholderData || searchQuery.isFetching}
        emptyText={emptyText}
        selectedAttachments={selected}
        open={open}
        anchorRef={anchorRef}
        changeRequestContext={context}
        onOpenChange={handleOpenChange}
        onSearchQueryChange={setQuery}
        onToggleItem={handleToggle}
      />
    </View>
  );
}

describe("ComposerGithubPicker keyboard activation", () => {
  beforeEach(() => {
    toggledItems.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it("attaches the active GitHub result when pressing Enter without clicking", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <PickerHarness onToggleItem={recordToggle} />
      </CoreRegistriesProvider>,
    );

    await userEvent.click(getByTestId("open-github-picker"));
    // SearchInput uses a 50ms autoFocus timer on web desktop.
    await new Promise((resolve) => setTimeout(resolve, 75));
    await nextFrame();

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="combobox-desktop-container"] input',
    );
    const listbox = document.querySelector<HTMLElement>(
      '[data-testid="combobox-desktop-container"] [role="listbox"]',
    );
    const issueRow = document.querySelector<HTMLElement>(
      '[data-testid="composer-github-option-issue:17"]',
    );
    const prRow = document.querySelector<HTMLElement>(
      '[data-testid="composer-github-option-change_request:42"]',
    );

    expect(searchInput).toBeTruthy();
    expect(listbox).toBeTruthy();
    expect(issueRow).toBeTruthy();
    expect(prRow).toBeTruthy();
    expect(document.activeElement).toBe(searchInput);
    expect(searchInput?.getAttribute("role")).toBe("combobox");
    expect(searchInput?.getAttribute("aria-controls")).toBe(listbox?.id);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(issueRow?.id);
    expect(prRow?.getAttribute("tabindex")).toBe("-1");
    expect(getComputedStyle(issueRow!).outlineStyle).toBe("none");

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(prRow?.id);

    await userEvent.keyboard("{Enter}");
    await nextFrame();
    expect(toggledItems.map((item) => `${item.kind}:${item.number}`)).toEqual([
      "change_request:42",
    ]);
  });

  it("ignores Enter while a second search query is pending instead of toggling stale results", async () => {
    const controlled = createControlledForgeClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = fakeHostRuntime({ "srv-test": { client: controlled.client } });
    const { getByTestId } = render(
      <HostRuntimeStoreProvider store={runtime}>
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <QueryBackedPickerHarness client={controlled.client} onToggleItem={recordToggle} />
          </CoreRegistriesProvider>
        </QueryClientProvider>
      </HostRuntimeStoreProvider>,
    );

    await userEvent.click(getByTestId("open-github-picker"));
    await new Promise((resolve) => setTimeout(resolve, 75));
    await expect.poll(() => controlled.hasQuery("")).toBe(true);
    controlled.resolveQuery("", [FORGE_ITEMS[0]]);
    await expect
      .poll(() => document.querySelector('[data-testid="composer-github-option-issue:17"]'))
      .not.toBeNull();

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="combobox-desktop-container"] input',
    )!;
    await userEvent.type(searchInput, "wire");
    await expect.poll(() => controlled.hasQuery("wire")).toBe(true);

    // While query "wire" is still pending, stale results must be hidden and Enter must do nothing.
    expect(document.querySelector('[data-testid="composer-github-option-issue:17"]')).toBeNull();
    expect(document.querySelector('[data-testid="combobox-empty-text"]')?.textContent).toBe(
      "Searching…",
    );
    await userEvent.keyboard("{Enter}");
    await nextFrame();
    expect(toggledItems).toEqual([]);
    expect(document.querySelector('[data-testid="combobox-desktop-container"]')).not.toBeNull();

    // Once query "wire" settles, Enter attaches the matching result.
    controlled.resolveQuery("wire", [FORGE_ITEMS[1]]);
    await expect
      .poll(() =>
        document.querySelector('[data-testid="composer-github-option-change_request:42"]'),
      )
      .not.toBeNull();
    await userEvent.keyboard("{Enter}");
    await nextFrame();
    expect(toggledItems.map((item) => `${item.kind}:${item.number}`)).toEqual([
      "change_request:42",
    ]);
    queryClient.clear();
  });
});
