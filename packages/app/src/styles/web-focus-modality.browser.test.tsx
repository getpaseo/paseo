import React, { useCallback, useMemo, useState } from "react";
import { cleanup, render } from "@testing-library/react";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { FormTextInput } from "@/components/ui/form-field";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SelectField } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { installWebFocusModality, isWebKeyboardFocusNavActive } from "./web-focus-modality";

const SEGMENT_OPTIONS = [
  { value: "a" as const, label: "Alpha", testID: "seg-a" },
  { value: "b" as const, label: "Beta", testID: "seg-b" },
];

const SELECT_OPTIONS = [
  { id: "one", value: "one", label: "One", testID: "choice-opt-1" },
  { id: "two", value: "two", label: "Two", testID: "choice-opt-2" },
];

function FocusSurface() {
  const [checked, setChecked] = useState(false);
  const [segment, setSegment] = useState<"a" | "b">("a");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>("one");
  const selectedDisplay = useMemo(
    () => ({ label: selected === "two" ? "Two" : "One" }),
    [selected],
  );
  const handleSelectChange = useCallback((next: string) => setSelected(next), []);

  return (
    <View testID="focus-surface">
      <div data-testid="inert-container" tabIndex={-1}>
        Container
      </div>
      <Button testID="primary-btn" onPress={vi.fn()}>
        Save
      </Button>
      <ExternalLink href="https://paseo.sh" label="Docs" testID="docs-link" />
      <Switch
        value={checked}
        onValueChange={setChecked}
        accessibilityLabel="Notifications"
        testID="notif-switch"
      />
      <SegmentedControl value={segment} onValueChange={setSegment} options={SEGMENT_OPTIONS} />
      <FormTextInput testID="form-input" placeholder="Name" />
      <SearchField
        testID="search-input"
        value={search}
        onChangeText={setSearch}
        placeholder="Filter"
        clearAccessibilityLabel="Clear"
      />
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
    </View>
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe("web focus modality", () => {
  let uninstall: () => void;

  beforeEach(() => {
    uninstall = installWebFocusModality();
  });

  afterEach(() => {
    cleanup();
    uninstall();
  });

  it("shows themed rings only on Tab navigation, suppresses shortcuts/clicks/containers, and avoids double rings", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <FocusSurface />
      </CoreRegistriesProvider>,
    );

    const container = getByTestId("inert-container");
    const button = getByTestId("primary-btn");
    const link = getByTestId("docs-link");
    const switchControl = getByTestId("notif-switch");
    const switchTrack = switchControl.querySelector<HTMLElement>('[data-switch-track="true"]')!;
    const segA = getByTestId("seg-a");
    const formInput = getByTestId("form-input");
    const searchInput = getByTestId("search-input");
    const selectTrigger = getByTestId("choice-trigger");

    expect(switchTrack).toBeTruthy();

    // Shortcuts and standalone modifiers never activate focus-ring modality.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
    button.focus();
    expect(isWebKeyboardFocusNavActive()).toBe(false);
    expect(getComputedStyle(button).outlineStyle).toBe("none");

    // Pointer clicks clear modality and leave no outline.
    await userEvent.click(button);
    expect(isWebKeyboardFocusNavActive()).toBe(false);
    expect(getComputedStyle(button).outlineStyle).toBe("none");

    // Container with tabIndex=-1 never gets an outline even during Tab modality.
    await userEvent.tab();
    expect(isWebKeyboardFocusNavActive()).toBe(true);
    container.focus();
    expect(getComputedStyle(container).outlineStyle).toBe("none");

    // Tabbing onto Button, ExternalLink, Switch (track only), and SegmentedControl shows rings.
    button.focus();
    expect(getComputedStyle(button).outlineStyle).toBe("solid");
    expect(getComputedStyle(button).outlineWidth).toBe("2px");

    await userEvent.tab();
    expect(document.activeElement).toBe(link);
    expect(getComputedStyle(link).outlineStyle).toBe("solid");
    expect(getComputedStyle(link).outlineWidth).toBe("2px");

    await userEvent.tab();
    expect(document.activeElement).toBe(switchControl);
    expect(getComputedStyle(switchControl).outlineStyle).toBe("none");
    expect(getComputedStyle(switchTrack).outlineStyle).toBe("solid");
    expect(getComputedStyle(switchTrack).outlineWidth).toBe("2px");

    await userEvent.tab();
    expect(document.activeElement).toBe(segA);
    expect(getComputedStyle(segA).outlineStyle).toBe("solid");
    expect(getComputedStyle(segA).outlineWidth).toBe("2px");

    // FormTextInput and SearchField keep their frame focus ring without an inner input double ring.
    formInput.focus();
    expect(getComputedStyle(formInput).outlineWidth).toBe("0px");
    searchInput.focus();
    expect(getComputedStyle(searchInput).outlineWidth).toBe("0px");

    // SelectField keeps its single inner SelectFieldTrigger focus ring with no outer Pressable double ring.
    selectTrigger.focus();
    expect(getComputedStyle(selectTrigger).outlineWidth).toBe("0px");

    // Pointer interaction clears keyboard-nav modality.
    await userEvent.click(button);
    expect(isWebKeyboardFocusNavActive()).toBe(false);
    expect(getComputedStyle(button).outlineStyle).toBe("none");
  });

  it("ignores Tab when an in-control handler consumes it without moving focus", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <FocusSurface />
      </CoreRegistriesProvider>,
    );

    const button = getByTestId("primary-btn");
    button.focus();
    const stopTab = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        event.preventDefault();
      }
    };
    button.addEventListener("keydown", stopTab);

    try {
      await userEvent.tab();
      await nextFrame();
      expect(document.activeElement).toBe(button);
      expect(isWebKeyboardFocusNavActive()).toBe(false);
      expect(getComputedStyle(button).outlineStyle).toBe("none");
    } finally {
      button.removeEventListener("keydown", stopTab);
    }
  });

  it("keeps non-searchable SelectField Combobox options out of Tab order and updates aria-activedescendant without stuck row-0 outlines", async () => {
    const { getByTestId } = render(
      <CoreRegistriesProvider>
        <FocusSurface />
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
});
