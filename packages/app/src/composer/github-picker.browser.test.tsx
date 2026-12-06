import React, { useCallback, useRef, useState } from "react";
import { View } from "react-native";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { UserComposerAttachment } from "@/attachments/types";
import { Button } from "@/components/ui/button";
import { toggleForgeAttachmentFromPicker } from "@/composer/actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { getForgePresentation } from "@/git/forge";
import { installWebFocusModality } from "@/styles/web-focus-modality";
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
        items={FORGE_ITEMS}
        searchQuery={query}
        emptyText="No results"
        selectedAttachments={selected}
        open={open}
        anchorRef={anchorRef}
        changeRequestContext={getForgePresentation("github").changeRequestContext}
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

describe("ComposerGithubPicker keyboard activation", () => {
  let uninstallModality: () => void;

  beforeEach(() => {
    toggledItems.length = 0;
    uninstallModality = installWebFocusModality();
  });

  afterEach(() => {
    cleanup();
    uninstallModality();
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
});
