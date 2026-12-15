import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerMinInputHeight } from "@/constants/presentation";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ComposerInputPresentation } from "@/composer/input/presentation";
import { i18n } from "@/i18n/i18next";
import { CompactAttachments, type AttachmentEntry } from "./index";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(node: React.ReactNode) {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root?.render(<CoreRegistriesProvider>{node}</CoreRegistriesProvider>));
}

function find(testId: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`Nothing rendered as ${testId}`);
  return found;
}

function findByLabel(label: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`Nothing labelled ${label}`);
  return found;
}

function press(element: HTMLElement) {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const LONG_NAME = "data_cached_2026-12-10T07-30-00.csv";

function fileEntry(name: string, onRemove: (() => void) | null): AttachmentEntry {
  return {
    key: name,
    lead: { type: "icon", icon: null },
    title: name,
    type: "CSV",
    kind: { type: "file", fileType: "CSV" },
    open: null,
    openLabel: name,
    onRemove,
    removeLabel: `Remove ${name}`,
    testID: `entry-${name}`,
  };
}

const sixFiles = (onRemove: (() => void) | null) =>
  Array.from({ length: 6 }, (_, i) => fileEntry(`data_cached_${i}.csv`, onRemove));

const CAP = 147;
const noop = () => {};
const capStyle = { width: 360, maxHeight: CAP };
const textStyle = { height: composerMinInputHeight };
const toolbarStyle = { height: 32 };
const wrapperStyle = { flexShrink: 1, flexDirection: "column", gap: 12, padding: 8 } as const;
const text = <View testID="text" style={textStyle} />;
const toolbar = <View testID="toolbar" style={toolbarStyle} />;
const tray = <CompactAttachments entries={sixFiles(noop)} fill />;

function CappedComposer() {
  return (
    <View testID="cap" style={capStyle}>
      <ComposerInputPresentation
        fullscreen={false}
        controlSizing="touch"
        surface={text}
        toolbar={toolbar}
        send={null}
        error={null}
        onExit={noop}
        inputWrapperRef={null}
        inputWrapperStyle={wrapperStyle}
        inputPointerEvents="auto"
        attachmentSlot={tray}
        showFullscreenButton={false}
        onEnter={noop}
        overlay={null}
      />
    </View>
  );
}

it("is one summary line that keeps the composer's text and toolbar inside the cap", () => {
  mount(<CappedComposer />);

  const cap = find("cap").getBoundingClientRect();
  expect(find("toolbar").getBoundingClientRect().bottom).toBeLessThanOrEqual(cap.bottom);
  expect(find("text").getBoundingClientRect().height).toBeGreaterThanOrEqual(
    composerMinInputHeight,
  );
  expect(find("attachment-summary").getBoundingClientRect().height).toBeLessThanOrEqual(28);
  expect(find("attachment-summary").textContent).toContain("6 attachments");
});

it("is a chip for one attachment, with its remove button", () => {
  const onRemove = vi.fn();
  mount(<CompactAttachments entries={[fileEntry(LONG_NAME, onRemove)]} />);

  expect(document.querySelector('[data-testid="attachment-summary"]')).toBeNull();
  press(findByLabel(`Remove ${LONG_NAME}`));
  expect(onRemove).toHaveBeenCalledTimes(1);
});

it("opens the full list from the summary and removes from it", () => {
  const onRemove = vi.fn();
  mount(<CompactAttachments entries={sixFiles(onRemove)} />);

  press(find("attachment-summary"));
  const list = find("attachment-list");
  expect(list.textContent).toContain("data_cached_5.csv");

  press(findByLabel("Remove data_cached_2.csv"));
  expect(onRemove).toHaveBeenCalledTimes(1);
});

it("offers no remove on a sent message's attachments", () => {
  mount(<CompactAttachments entries={sixFiles(null)} />);

  press(find("attachment-summary"));
  expect(find("attachment-list")).toBeTruthy();
  expect(document.querySelector('[aria-label^="Remove"]')).toBeNull();
});

it("does not reopen the list when attachments grow again after dropping to one", () => {
  mount(<CompactAttachments entries={sixFiles(noop).slice(0, 2)} />);
  press(find("attachment-summary"));
  expect(find("attachment-list")).toBeTruthy();

  act(() =>
    root?.render(
      <CoreRegistriesProvider>
        <CompactAttachments entries={sixFiles(noop).slice(0, 1)} />
      </CoreRegistriesProvider>,
    ),
  );
  act(() =>
    root?.render(
      <CoreRegistriesProvider>
        <CompactAttachments entries={sixFiles(noop).slice(0, 2)} />
      </CoreRegistriesProvider>,
    ),
  );

  expect(document.querySelector('[data-testid="attachment-list"]')).toBeNull();
});

it("tells same-named files apart in the list by their detail", () => {
  const entries = [
    { ...fileEntry("index.ts", noop), key: "src", type: "TS", detail: "src/index.ts" },
    { ...fileEntry("index.ts", noop), key: "tests", type: "TS", detail: "tests/index.ts" },
  ];
  mount(<CompactAttachments entries={entries} />);

  press(find("attachment-summary"));
  const list = find("attachment-list").textContent ?? "";
  expect(list).toContain("src/index.ts");
  expect(list).toContain("tests/index.ts");
});
