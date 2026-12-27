import React, { act } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Dimensions, View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { isShown } from "@/test/visibility";
import {
  createStaticMeasuredWidthReader,
  type MeasuredWidthReader,
} from "@/hooks/use-measured-width";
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

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

function mount(node: React.ReactNode) {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root?.render(wrap(node)));
}

function wrap(node: React.ReactNode) {
  return (
    <SafeAreaProvider initialMetrics={SAFE_AREA}>
      <ViewportProvider>
        <CoreRegistriesProvider>
          <KeyboardRoot>
            <PortalProvider>
              <BottomSheetModalProvider>
                {node}
                <PortalHost name="modal" />
              </BottomSheetModalProvider>
            </PortalProvider>
          </KeyboardRoot>
        </CoreRegistriesProvider>
      </ViewportProvider>
    </SafeAreaProvider>
  );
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

const isCollapsed = () => document.querySelector('[data-testid="attachment-summary"]') !== null;

/** Layout settles after the first frame, when the line learns whether its chips fit. */
const collapsed = () => expect.poll(isCollapsed).toBe(true);

function press(element: HTMLElement) {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

/** A row too narrow for two chips, so several attachments collapse into the summary. */
const NARROW = 150;

function Row({ width, children }: { width: number; children: React.ReactNode }) {
  const style = React.useMemo(() => ({ width }), [width]);
  return <View style={style}>{children}</View>;
}

function inRow(width: number, children: React.ReactNode) {
  return <Row width={width}>{children}</Row>;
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

const noop = () => {};

it("is a chip for one attachment, with its remove button", () => {
  const onRemove = vi.fn();
  mount(<CompactAttachments entries={[fileEntry(LONG_NAME, onRemove)]} />);

  expect(document.querySelector('[data-testid="attachment-summary"]')).toBeNull();
  press(findByLabel(`Remove ${LONG_NAME}`));
  expect(onRemove).toHaveBeenCalledTimes(1);
});

it("opens the full list from the summary and removes from it", async () => {
  const onRemove = vi.fn();
  mount(inRow(NARROW, <CompactAttachments entries={sixFiles(onRemove)} />));
  await collapsed();

  expect(find("attachment-summary").textContent).toContain("6 attachments");
  press(find("attachment-summary"));
  const list = find("attachment-list");
  expect(list.textContent).toContain("data_cached_5.csv");

  press(findByLabel("Remove data_cached_2.csv"));
  expect(onRemove).toHaveBeenCalledTimes(1);
});

it("offers no remove on a sent message's attachments", async () => {
  mount(inRow(NARROW, <CompactAttachments entries={sixFiles(null)} />));
  await collapsed();

  press(find("attachment-summary"));
  expect(find("attachment-list")).toBeTruthy();
  expect(document.querySelector('[aria-label^="Remove"]')).toBeNull();
});

it("does not reopen the list when attachments grow again after dropping to one", async () => {
  mount(inRow(NARROW, <CompactAttachments entries={sixFiles(noop).slice(0, 2)} />));
  await collapsed();
  press(find("attachment-summary"));
  expect(find("attachment-list")).toBeTruthy();

  render(inRow(NARROW, <CompactAttachments entries={sixFiles(noop).slice(0, 1)} />));
  render(inRow(NARROW, <CompactAttachments entries={sixFiles(noop).slice(0, 2)} />));

  expect(document.querySelector('[data-testid="attachment-list"]')).toBeNull();
});

it("tells same-named files apart in the list by their detail", async () => {
  const entries = [
    { ...fileEntry("index.ts", noop), key: "src", type: "TS", detail: "src/index.ts" },
    { ...fileEntry("index.ts", noop), key: "tests", type: "TS", detail: "tests/index.ts" },
  ];
  mount(inRow(NARROW, <CompactAttachments entries={entries} />));
  await collapsed();

  press(find("attachment-summary"));
  const list = find("attachment-list").textContent ?? "";
  expect(list).toContain("src/index.ts");
  expect(list).toContain("tests/index.ts");
});

const pair = [fileEntry("a-report.csv", noop), fileEntry("b-notes.csv", noop)];

function render(node: React.ReactNode) {
  act(() => root?.render(wrap(node)));
}

it("collapses to summary when the row narrows and expands back to chips when widened", async () => {
  mount(inRow(800, <CompactAttachments entries={pair} />));
  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);
  expect(isCollapsed()).toBe(false);
  expect(find("entry-a-report.csv")).toBeTruthy();
  // The chips are the only copy of each name, so a query for the text finds one element.
  expect(document.body.textContent?.split("a-report.csv").length).toBe(2);

  render(inRow(NARROW, <CompactAttachments entries={pair} />));
  await expect.poll(isCollapsed).toBe(true);
  expect(document.querySelector('[data-testid="entry-a-report.csv"]')).toBeNull();

  render(inRow(800, <CompactAttachments entries={pair} />));
  await expect.poll(isCollapsed).toBe(false);
  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);
});

// Nothing waits here, so these see what is drawn before any layout event is delivered.
it("shows chips that fit before any layout event", () => {
  mount(inRow(800, <CompactAttachments entries={pair} />));

  expect(isCollapsed()).toBe(false);
  expect(isShown(find("entry-a-report.csv"))).toBe(true);
});

it("shows the summary, and no chip, before any layout event when the chips do not fit", () => {
  mount(inRow(NARROW, <CompactAttachments entries={pair} />));

  expect(isCollapsed()).toBe(true);
  expect(document.querySelector('[data-testid="entry-a-report.csv"]')).toBeNull();
});

it("opens the list as a popover anchored to the summary on a wide screen", async () => {
  await page.viewport(1000, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(1000);
  mount(inRow(NARROW, <CompactAttachments entries={pair} />));
  await collapsed();

  const summary = find("attachment-summary").getBoundingClientRect();
  press(find("attachment-summary"));
  // Below the summary, rather than a sheet at the foot of the screen.
  await expect
    .poll(() => find("attachment-list").getBoundingClientRect().top)
    .toBeGreaterThanOrEqual(summary.bottom);
  const list = find("attachment-list").getBoundingClientRect();
  expect(list.width).toBeGreaterThan(0);
  expect(list.bottom).toBeLessThan(window.innerHeight - 100);
});

function workspaceFile(path: string, detail = path): AttachmentEntry {
  const name = path.split("/").pop() ?? path;
  return {
    ...fileEntry(name, noop),
    key: detail,
    type: "TS",
    detail,
    testID: `entry-${detail}`,
  };
}

it("tells same-named files apart on their chips, with no list to open", async () => {
  await page.viewport(1000, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(1000);
  mount(
    inRow(
      800,
      <CompactAttachments
        entries={[workspaceFile("src/a/index.ts"), workspaceFile("src/b/index.ts")]}
      />,
    ),
  );

  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);
  expect(isCollapsed()).toBe(false);
  expect(find("entry-src/a/index.ts").textContent).toContain("src/a/index.ts");
  expect(find("entry-src/b/index.ts").textContent).toContain("src/b/index.ts");
});

it("tells two line ranges of one file apart on their chips", async () => {
  mount(
    inRow(
      800,
      <CompactAttachments
        entries={[
          workspaceFile("src/app.ts", "src/app.ts · 12-24"),
          workspaceFile("src/app.ts", "src/app.ts · 30-40"),
        ]}
      />,
    ),
  );

  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);
  expect(find("entry-src/app.ts · 12-24").textContent).toContain("12-24");
  expect(find("entry-src/app.ts · 30-40").textContent).toContain("30-40");
});

it("shows a lone file's path from its chip, which opens nothing else", async () => {
  await page.viewport(1000, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(1000);
  mount(inRow(800, <CompactAttachments entries={[workspaceFile("src/deep/dir/index.ts")]} />));
  const chip = find("entry-src/deep/dir/index.ts");
  expect(chip.textContent).not.toContain("src/deep/dir");

  press(chip.querySelector<HTMLElement>('[aria-label="index.ts"]') ?? chip);
  await expect.poll(() => find("attachment-list").textContent).toContain("src/deep/dir/index.ts");
});

it("does not open a list for a chip that has nothing more to say", () => {
  mount(inRow(800, <CompactAttachments entries={[fileEntry("notes.csv", noop)]} />));

  press(findByLabel("notes.csv"));
  expect(document.querySelector('[data-testid="attachment-list"]')).toBeNull();
});

it("does not reopen a file's path list when the file is added back after removing it there", async () => {
  await page.viewport(1000, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(1000);
  const kept = workspaceFile("src/kept.ts");
  const removed = workspaceFile("src/removed.ts");
  mount(inRow(800, <CompactAttachments entries={[kept, removed]} />));
  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);
  press(find("entry-src/removed.ts").querySelector<HTMLElement>('[aria-label="removed.ts"]')!);
  await expect.poll(() => find("attachment-list").textContent).toContain("src/removed.ts");

  render(inRow(800, <CompactAttachments entries={[kept]} />));
  await expect.poll(() => document.querySelector('[data-testid="attachment-list"]')).toBeNull();
  render(inRow(800, <CompactAttachments entries={[kept, removed]} />));
  await expect.poll(() => document.querySelectorAll('[data-testid^="entry-"]').length).toBe(2);

  expect(document.querySelector('[data-testid="attachment-list"]')).toBeNull();
});

it("names a root-level file's type, not its name twice, in the list", async () => {
  const readme = { ...workspaceFile("README.md"), type: "MD" };
  mount(inRow(NARROW, <CompactAttachments entries={[readme, fileEntry("b.csv", noop)]} />));
  await collapsed();

  press(find("attachment-summary"));
  const row = find("entry-README.md").textContent ?? "";
  expect(row.split("README.md").length).toBe(2);
  expect(row).toContain("MD");
});

it("lets the popover list scroll to its last attachment", async () => {
  await page.viewport(1000, 600);
  await expect.poll(() => Dimensions.get("window").width).toBe(1000);
  const onRemoveLast = vi.fn();
  const many = Array.from({ length: 14 }, (_, i) =>
    fileEntry(`file-${i}.csv`, i === 13 ? onRemoveLast : noop),
  );
  mount(inRow(NARROW, <CompactAttachments entries={many} />));
  await collapsed();

  press(find("attachment-summary"));
  await expect
    .poll(() => document.querySelector('[data-testid="entry-file-13.csv"]'))
    .not.toBeNull();
  const last = find("entry-file-13.csv");
  const scroller = scrollableAncestor(last);

  scroller.scrollTop = scroller.scrollHeight;
  await page.getByRole("button", { name: "Remove file-13.csv" }).click();
  expect(onRemoveLast).toHaveBeenCalledTimes(1);
});

function wrappableTypeEntries(onRemove: (() => void) | null): AttachmentEntry[] {
  function entry(name: string, id: string): AttachmentEntry {
    return {
      ...fileEntry(name, onRemove),
      key: id,
      type: `quote-${id}`,
      kind: { type: "other", name },
    };
  }
  return [
    entry("a.md", "335d2812-6dbb-423d-bce8-c87a12345678"),
    entry("b.md", "fad620c7-a340-414c-b673-a44112345678"),
    entry("c.txt", "e87a016e-01bc-4f2a-9c12-987612345678"),
  ];
}

async function expectStablyCollapsed(frames = 15) {
  await collapsed();
  for (let i = 0; i < frames; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(isCollapsed()).toBe(true);
  }
}

const ROOM_700: MeasuredWidthReader = createStaticMeasuredWidthReader(700);

it("keeps overflowing composer chips collapsed when type labels can wrap", async () => {
  mount(inRow(700, <CompactAttachments entries={wrappableTypeEntries(noop)} />));
  await expectStablyCollapsed();
});

it("keeps overflowing sent message chips collapsed when type labels can wrap", async () => {
  mount(<CompactAttachments entries={wrappableTypeEntries(null)} room={ROOM_700} />);
  await expectStablyCollapsed();
});

function scrollableAncestor(element: HTMLElement): HTMLElement {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  throw new Error("The list has no scrolling ancestor");
}
