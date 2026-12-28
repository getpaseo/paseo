import React, { useCallback, useMemo, useRef, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { HostPicker, type HostPickerHost } from "@/components/hosts/host-picker";
import { Button } from "@/components/ui/button";
import { Combobox, ComboboxItem } from "@/components/ui/combobox";
import { SelectField } from "@/components/ui/select-field";

const SELECT_OPTIONS = [
  { id: "one", value: "one", label: "One", testID: "choice-opt-1" },
  { id: "two", value: "two", label: "Two", testID: "choice-opt-2" },
];

const PICKER_HOSTS: HostPickerHost[] = [
  { serverId: "srv-alpha", label: "Alpha Host" },
  { serverId: "srv-beta", label: "Beta Host" },
  ...Array.from({ length: 9 }, (_, index) => ({
    serverId: `srv-${index + 3}`,
    label: `Host ${index + 3}`,
  })),
];

function hostOptionTestId(serverId: string): string {
  return `picker-host-${serverId}`;
}

function SelectFieldHarness() {
  const [selected, setSelected] = useState<string | null>("one");
  const selectedDisplay = useMemo(
    () => ({ label: selected === "two" ? "Two" : "One" }),
    [selected],
  );
  const handleSelectChange = useCallback((next: string) => setSelected(next), []);
  return (
    <SelectField
      label="Choice"
      value={selected}
      selectedDisplay={selectedDisplay}
      options={SELECT_OPTIONS}
      onChange={handleSelectChange}
      placeholder="Pick"
      emptyText="None"
      triggerTestID="choice-trigger"
    />
  );
}

function HeaderSearchComboboxSurface() {
  const anchorRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("default");
  const [query, setQuery] = useState("");
  const handleToggle = useCallback(() => setOpen((prev) => !prev), []);
  const options = useMemo(
    () =>
      [
        { id: "default", label: "Default permissions" },
        { id: "full", label: "Full access" },
      ].filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase())),
    [query],
  );
  const header = useMemo(
    () => ({
      title: "Mode",
      search: {
        onChange: setQuery,
        placeholder: "Search modes",
        testID: "mode-header-search",
      },
    }),
    [],
  );
  const renderOption = useCallback(
    (args: {
      option: { id: string; label: string };
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => (
      <ComboboxItem
        label={args.option.label}
        selected={args.selected}
        active={args.active}
        onPress={args.onPress}
        testID={`mode-option-${args.option.id}`}
      />
    ),
    [],
  );

  return (
    <View ref={anchorRef}>
      <Button testID="mode-picker-trigger" onPress={handleToggle}>
        Mode
      </Button>
      <Combobox
        options={options}
        value={value}
        onSelect={setValue}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        header={header}
        renderOption={renderOption}
      />
    </View>
  );
}

const LONG_PICKER_OPTIONS = Array.from({ length: 24 }, (_, index) => ({
  id: `branch-${index}`,
  label: `feature/branch-${index}`,
}));

function LongOptionsComboboxSurface() {
  const anchorRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("branch-0");
  const handleToggle = useCallback(() => setOpen((prev) => !prev), []);
  const renderOption = useCallback(
    ({
      option,
      selected: isSelected,
      active,
      onPress,
    }: {
      option: { id: string; label: string };
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => (
      <ComboboxItem
        label={option.label}
        selected={isSelected}
        active={active}
        onPress={onPress}
        testID={`long-opt-${option.id}`}
      />
    ),
    [],
  );

  return (
    <View ref={anchorRef}>
      <Button testID="long-picker-trigger" onPress={handleToggle}>
        Branch
      </Button>
      <Combobox
        options={LONG_PICKER_OPTIONS}
        value={selected}
        onSelect={setSelected}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        searchable
        searchPlaceholder="Search branches"
        renderOption={renderOption}
      />
    </View>
  );
}

function SearchableHostPickerSurface() {
  const anchorRef = useRef<View | null>(null);
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState("srv-alpha");
  const handleToggle = useCallback(() => setOpen((prev) => !prev), []);
  return (
    <View ref={anchorRef}>
      <HostPicker
        hosts={PICKER_HOSTS}
        value={hostId}
        onSelect={setHostId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        searchable
        title="Pick host"
        hostOptionTestID={hostOptionTestId}
      >
        <Button testID="picker-trigger" onPress={handleToggle}>
          Pick host
        </Button>
      </HostPicker>
    </View>
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function findScrollableAncestor(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null;
  while (current) {
    const style = getComputedStyle(current);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      current.scrollHeight > current.clientHeight
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

describe("Combobox WAI-ARIA and active-row scrolling", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps non-searchable SelectField Combobox options out of Tab order and updates aria-activedescendant without stuck row-0 outlines", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <SelectFieldHarness />
      </CoreRegistriesProvider>,
    );

    const trigger = getByTestId("choice-trigger");
    await userEvent.click(trigger);
    await nextFrame();
    await nextFrame();

    const popup = document.querySelector<HTMLElement>('[data-testid="combobox-desktop-container"]');
    const opt1 = document.querySelector<HTMLElement>('[data-testid="choice-opt-1"]');
    const opt2 = document.querySelector<HTMLElement>('[data-testid="choice-opt-2"]');
    expect(popup).toBeTruthy();
    expect(opt1).toBeTruthy();
    expect(opt2).toBeTruthy();

    expect(popup?.getAttribute("role")).toBe("listbox");
    expect(opt1?.getAttribute("role")).toBe("option");
    expect(opt2?.getAttribute("role")).toBe("option");
    expect(opt1?.getAttribute("tabindex")).toBe("-1");
    expect(opt2?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(popup);
    expect(getComputedStyle(popup!).outlineStyle).toBe("none");
    expect(getComputedStyle(opt1!).outlineStyle).toBe("none");
    expect(popup?.getAttribute("aria-activedescendant")).toBe(opt1?.id);

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    expect(document.activeElement).toBe(popup);
    expect(popup?.getAttribute("aria-activedescendant")).toBe(opt2?.id);
    expect(getComputedStyle(opt1!).outlineStyle).toBe("none");
    expect(getComputedStyle(opt2!).outlineStyle).toBe("none");
  });

  it("applies combobox, listbox, and option ARIA contracts to searchable custom HostPicker options without Tab stops", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByTestId } = render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <SearchableHostPickerSurface />
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );

    await userEvent.click(getByTestId("picker-trigger"));
    // SearchInput uses a 50ms autoFocus timer on web desktop.
    await new Promise((resolve) => setTimeout(resolve, 75));
    await nextFrame();

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="combobox-desktop-container"] input',
    );
    const listbox = document.querySelector<HTMLElement>(
      '[data-testid="combobox-desktop-container"] [role="listbox"]',
    );
    const host1 = document.querySelector<HTMLElement>('[data-testid="picker-host-srv-alpha"]');
    const host2 = document.querySelector<HTMLElement>('[data-testid="picker-host-srv-beta"]');

    expect(searchInput).toBeTruthy();
    expect(listbox).toBeTruthy();
    expect(host1).toBeTruthy();
    expect(host2).toBeTruthy();

    expect(document.activeElement).toBe(searchInput);
    expect(searchInput?.getAttribute("role")).toBe("combobox");
    expect(searchInput?.getAttribute("aria-expanded")).toBe("true");
    expect(searchInput?.getAttribute("aria-controls")).toBe(listbox?.id);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(host1?.id);

    expect(host1?.getAttribute("role")).toBe("option");
    expect(host2?.getAttribute("role")).toBe("option");
    expect(host1?.getAttribute("tabindex")).toBe("-1");
    expect(host2?.getAttribute("tabindex")).toBe("-1");
    expect(host1?.getAttribute("aria-selected")).toBe("true");
    expect(host2?.getAttribute("aria-selected")).toBe("false");

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(host2?.id);
    expect(getComputedStyle(host1!).outlineStyle).toBe("none");
    expect(getComputedStyle(host2!).outlineStyle).toBe("none");
    queryClient.clear();
  });

  it("connects header.search combobox input to listbox options on desktop pickers such as Mode", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <HeaderSearchComboboxSurface />
      </CoreRegistriesProvider>,
    );

    await userEvent.click(getByTestId("mode-picker-trigger"));
    await nextFrame();
    await nextFrame();

    const searchInput = document.querySelector<HTMLInputElement>(
      '[data-testid="mode-header-search"]',
    );
    const popup = document.querySelector<HTMLElement>('[data-testid="combobox-desktop-container"]');
    const listbox = document.querySelector<HTMLElement>(
      '[data-testid="combobox-desktop-container"] [role="listbox"]',
    );
    const optDefault = document.querySelector<HTMLElement>('[data-testid="mode-option-default"]');
    const optFull = document.querySelector<HTMLElement>('[data-testid="mode-option-full"]');

    expect(searchInput).toBeTruthy();
    expect(popup).toBeTruthy();
    expect(listbox).toBeTruthy();
    expect(optDefault).toBeTruthy();
    expect(optFull).toBeTruthy();

    expect(document.activeElement).toBe(searchInput);
    expect(popup?.getAttribute("role")).toBe("dialog");
    expect(popup?.getAttribute("aria-activedescendant")).toBeNull();
    expect(searchInput?.getAttribute("role")).toBe("combobox");
    expect(searchInput?.getAttribute("aria-expanded")).toBe("true");
    expect(searchInput?.getAttribute("aria-controls")).toBe(listbox?.id);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(optDefault?.id);

    await userEvent.keyboard("{ArrowDown}");
    await nextFrame();

    expect(document.activeElement).toBe(searchInput);
    expect(searchInput?.getAttribute("aria-activedescendant")).toBe(optFull?.id);
    expect(getComputedStyle(optDefault!).outlineStyle).toBe("none");
    expect(getComputedStyle(optFull!).outlineStyle).toBe("none");
  });

  it("scrolls overflowing Combobox options into view during virtual ArrowDown/ArrowUp navigation", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <LongOptionsComboboxSurface />
      </CoreRegistriesProvider>,
    );

    await userEvent.click(getByTestId("long-picker-trigger"));
    await new Promise((resolve) => setTimeout(resolve, 75));
    await nextFrame();

    const listbox = document.querySelector<HTMLElement>(
      '[data-testid="combobox-desktop-container"] [role="listbox"]',
    )!;
    const scrollContainer = findScrollableAncestor(listbox);
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer!.scrollHeight).toBeGreaterThan(scrollContainer!.clientHeight);
    expect(scrollContainer!.scrollTop).toBe(0);

    for (let step = 0; step < 18; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await nextFrame();

    const row18 = document.querySelector<HTMLElement>('[data-testid="long-opt-branch-18"]')!;
    const containerRectAfterDown = scrollContainer!.getBoundingClientRect();
    const row18Rect = row18.getBoundingClientRect();
    expect(scrollContainer!.scrollTop).toBeGreaterThan(0);
    expect(row18Rect.bottom).toBeLessThanOrEqual(containerRectAfterDown.bottom + 1);
    expect(row18Rect.top).toBeGreaterThanOrEqual(containerRectAfterDown.top - 1);

    // Arrow past the end wraps to index 0 and scrolls back to the top.
    for (let step = 18; step < 24; step += 1) {
      await userEvent.keyboard("{ArrowDown}");
    }
    await nextFrame();

    const row0 = document.querySelector<HTMLElement>('[data-testid="long-opt-branch-0"]')!;
    const containerRectAfterWrap = scrollContainer!.getBoundingClientRect();
    const row0Rect = row0.getBoundingClientRect();
    expect(row0Rect.top).toBeGreaterThanOrEqual(containerRectAfterWrap.top - 1);
    expect(row0Rect.bottom).toBeLessThanOrEqual(containerRectAfterWrap.bottom + 1);
  });
});
