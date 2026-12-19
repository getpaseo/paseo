import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { SettingsCard, SettingsInput, SettingsRow, SettingsSwitch } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { FormTextInput } from "@/components/ui/form-field";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function noop() {}

// SettingsCard adds 1px border on each side and SettingsRow adds 16px horizontal padding on each
// side, so a container of `innerWidth + 34` gives the row an exact `innerWidth` content box.
function mountAtInnerWidth(innerWidth: number, children: ReactNode) {
  act(() => root?.unmount());
  container?.remove();
  container = document.createElement("div");
  container.style.width = `${innerWidth + 34}px`;
  document.body.appendChild(container);
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  root = createRoot(container);
  act(() => {
    root?.render(
      <ActionRegistryProvider actions={actions} scopes={scopes}>
        <SettingsCard>{children}</SettingsCard>
      </ActionRegistryProvider>,
    );
  });
}

function element(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`Nothing rendered as ${testID}`);
  return found;
}

function rowMetrics(rowTestID: string) {
  const rowEl = element(rowTestID);
  const style = getComputedStyle(rowEl);
  const padLeft = Number.parseFloat(style.paddingLeft);
  const padRight = Number.parseFloat(style.paddingRight);
  const rect = rowEl.getBoundingClientRect();
  const children = [...rowEl.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
  const leadEl = children[0];
  const controlEl = children[1] ?? null;
  if (!leadEl) throw new Error(`Row ${rowTestID} has no lead slot`);
  return {
    rowEl,
    rect,
    innerLeft: rect.left + padLeft,
    innerRight: rect.right - padRight,
    innerWidth: rect.width - padLeft - padRight,
    leadEl,
    leadRect: leadEl.getBoundingClientRect(),
    controlEl,
    controlRect: controlEl ? controlEl.getBoundingClientRect() : null,
  };
}

function assertNoOverlapOrOverflow(rowTestID: string) {
  const { innerLeft, innerRight, leadRect, controlRect } = rowMetrics(rowTestID);
  expect(leadRect.left).toBeGreaterThanOrEqual(innerLeft - 1);
  expect(leadRect.right).toBeLessThanOrEqual(innerRight + 1);
  if (!controlRect) return;
  expect(controlRect.left).toBeGreaterThanOrEqual(innerLeft - 1);
  expect(controlRect.right).toBeLessThanOrEqual(innerRight + 1);
  const wrapped = controlRect.top >= leadRect.bottom - 1;
  const sideBySide = controlRect.left >= leadRect.right - 1;
  expect(wrapped || sideBySide).toBe(true);
}

function isWrapped(rowTestID: string): boolean {
  const { leadRect, controlRect } = rowMetrics(rowTestID);
  if (!controlRect) throw new Error(`Row ${rowTestID} has no control`);
  return controlRect.top >= leadRect.bottom - 1;
}

function textNode(rowTestID: string, text: string): HTMLElement {
  const found = [...element(rowTestID).querySelectorAll("div")].find(
    (node) => node.textContent === text && node.children.length === 0,
  );
  if (!found) throw new Error(`No text "${text}" in ${rowTestID}`);
  return found;
}

const WIDTHS = [308, 324, 334, 414, 654] as const;

const MODEL_SELECTION_OPTIONS: SegmentedControlOption<string>[] = [
  { value: "auto", label: "Automatic" },
  { value: "manual", label: "Manual" },
];

const PROVIDER_OPTIONS: SegmentedControlOption<string>[] = [
  { value: "local", label: "Local" },
  { value: "openai", label: "OpenAI" },
];

const CONTENT_WIDTH_OPTIONS: SegmentedControlOption<string>[] = [
  { value: "default", label: "Default" },
  { value: "wide", label: "Wide" },
  { value: "full", label: "Full" },
];

describe("settings row adaptive layout", () => {
  it.each(WIDTHS)(
    "keeps switches inline without crushing labels or overflowing at %dpx",
    (width) => {
      mountAtInnerWidth(
        width,
        <SettingsSwitch
          label="Archive merged PR workspaces"
          hint="Automatically archive clean Paseo workspaces after their pull request is merged"
          value={true}
          onValueChange={noop}
          testID="switch-row"
        />,
      );

      assertNoOverlapOrOverflow("switch-row");
      expect(isWrapped("switch-row")).toBe(false);
      expect(rowMetrics("switch-row").leadRect.width).toBeGreaterThanOrEqual(120);
    },
  );

  it("avoids premature wrapping for rows that fit side by side at 308px and 324px", () => {
    mountAtInnerWidth(
      308,
      <SettingsRow label="Provider" testID="voice-provider-row">
        <SegmentedControl value="openai" onValueChange={noop} options={PROVIDER_OPTIONS} />
      </SettingsRow>,
    );
    assertNoOverlapOrOverflow("voice-provider-row");
    expect(isWrapped("voice-provider-row")).toBe(false);

    mountAtInnerWidth(
      324,
      <>
        <SettingsRow label="View" testID="sidebar-view-row">
          <DropdownMenu>
            <DropdownTrigger>Default view</DropdownTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem selected onSelect={noop}>
                Default view
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
        <SettingsRow label="Direct" hint="localhost:6768" testID="host-direct-row">
          <View style={INLINE_GROUP_STYLE}>
            <Text>Timeout</Text>
            <Button variant="ghost" onPress={noop}>
              Remove
            </Button>
          </View>
        </SettingsRow>
      </>,
    );

    for (const id of ["sidebar-view-row", "host-direct-row"]) {
      assertNoOverlapOrOverflow(id);
      expect(isWrapped(id)).toBe(false);
    }
  });

  it("keeps Model selection inline whenever the control fits beside its hint", () => {
    const row = (
      <SettingsRow
        label="Model selection"
        hint="Choose how models are picked"
        testID="model-selection-row"
      >
        <SegmentedControl value="auto" onValueChange={noop} options={MODEL_SELECTION_OPTIONS} />
      </SettingsRow>
    );
    const id = "model-selection-row";
    mountAtInnerWidth(414, row);
    assertNoOverlapOrOverflow(id);
    expect(isWrapped(id)).toBe(false);

    // Automatic and Manual vary in width with the browser font.
    const controlWidth = rowMetrics(id).controlRect!.width;
    const requiredWidth = 120 + 12 + controlWidth; // Hinted label and column gap.
    mountAtInnerWidth(324, row);
    assertNoOverlapOrOverflow(id);
    expect(isWrapped(id)).toBe(requiredWidth > 324);
  });

  it("wraps wide intrinsic controls on narrow rows (324px/334px) and keeps Content width inline when room exists (414px/654px)", () => {
    for (const width of [324, 334] as const) {
      mountAtInnerWidth(
        width,
        <>
          <SettingsRow
            label="Wide intrinsic control"
            hint="Wraps cleanly once lead basis + gap + control exceed row width"
            testID="wide-intrinsic-row"
          >
            {WIDE_INTRINSIC_CONTROL}
          </SettingsRow>
          <SettingsRow
            label="Content width"
            hint="Controls the maximum width of conversation text"
            testID="content-width-row"
          >
            <SegmentedControl
              value="default"
              onValueChange={noop}
              options={CONTENT_WIDTH_OPTIONS}
            />
          </SettingsRow>
        </>,
      );

      assertNoOverlapOrOverflow("wide-intrinsic-row");
      expect(isWrapped("wide-intrinsic-row")).toBe(true);
      expect(rowMetrics("wide-intrinsic-row").leadRect.width).toBeGreaterThanOrEqual(width - 2);

      assertNoOverlapOrOverflow("content-width-row");
      expect(rowMetrics("content-width-row").leadRect.width).toBeGreaterThanOrEqual(120);
    }

    for (const width of [414, 654] as const) {
      mountAtInnerWidth(
        width,
        <>
          <SettingsRow
            label="Wide intrinsic control"
            hint="Stays inline once lead basis + gap + control fit on one line"
            testID="wide-intrinsic-row"
          >
            {WIDE_INTRINSIC_CONTROL}
          </SettingsRow>
          <SettingsRow
            label="Content width"
            hint="Controls the maximum width of conversation text"
            testID="content-width-row"
          >
            <SegmentedControl
              value="default"
              onValueChange={noop}
              options={CONTENT_WIDTH_OPTIONS}
            />
          </SettingsRow>
        </>,
      );

      for (const id of ["wide-intrinsic-row", "content-width-row"]) {
        assertNoOverlapOrOverflow(id);
        expect(isWrapped(id)).toBe(false);
        expect(rowMetrics(id).leadRect.width).toBeGreaterThanOrEqual(120);
      }
    }
  });

  it("wraps fluid text inputs to 100% width on 308px/324px/334px and holds compact ~240px width inline on 414px/654px", () => {
    for (const width of [308, 324, 334] as const) {
      mountAtInnerWidth(
        width,
        <>
          <SettingsRow
            label="Interface font"
            hint="Used for menus, labels, and UI text"
            controlLayout="fill"
            testID="interface-font-row"
          >
            <FormTextInput
              initialValue=""
              onChangeText={noop}
              placeholder="System default"
              testID="interface-font-input"
            />
          </SettingsRow>
          <SettingsInput
            label="API key"
            hint="Stored on this host"
            initialValue=""
            onChangeText={noop}
            placeholder="sk-..."
            testID="api-key-row"
          />
        </>,
      );

      for (const id of ["interface-font-row", "api-key-row"]) {
        assertNoOverlapOrOverflow(id);
        expect(isWrapped(id)).toBe(true);
        const metrics = rowMetrics(id);
        const inputFrameRect = metrics.controlEl!.firstElementChild!.getBoundingClientRect();
        expect(metrics.leadRect.width).toBeGreaterThanOrEqual(metrics.innerWidth - 2);
        expect(metrics.controlRect!.width).toBeGreaterThanOrEqual(metrics.innerWidth - 2);
        expect(inputFrameRect.width).toBeGreaterThanOrEqual(metrics.innerWidth - 2);
        expect(Math.abs(inputFrameRect.left - metrics.innerLeft)).toBeLessThanOrEqual(1);
        expect(Math.abs(inputFrameRect.right - metrics.innerRight)).toBeLessThanOrEqual(1);
      }
    }

    for (const width of [414, 654] as const) {
      mountAtInnerWidth(
        width,
        <>
          <SettingsRow
            label="Interface font"
            hint="Used for menus, labels, and UI text"
            controlLayout="fill"
            testID="interface-font-row"
          >
            <FormTextInput
              initialValue=""
              onChangeText={noop}
              placeholder="System default"
              testID="interface-font-input"
            />
          </SettingsRow>
          <SettingsInput
            label="API key"
            hint="Stored on this host"
            initialValue=""
            onChangeText={noop}
            placeholder="sk-..."
            testID="api-key-row"
          />
        </>,
      );

      for (const id of ["interface-font-row", "api-key-row"]) {
        assertNoOverlapOrOverflow(id);
        expect(isWrapped(id)).toBe(false);
        const metrics = rowMetrics(id);
        const inputFrameRect = metrics.controlEl!.firstElementChild!.getBoundingClientRect();
        expect(metrics.leadRect.width).toBeGreaterThanOrEqual(120);
        expect(metrics.controlRect!.width).toBeGreaterThanOrEqual(238);
        expect(metrics.controlRect!.width).toBeLessThanOrEqual(245);
        expect(Math.abs(inputFrameRect.width - metrics.controlRect!.width)).toBeLessThanOrEqual(1);
      }
    }
  });

  it("never crushes long localized (German/Russian) labels or overflows long dropdown values", () => {
    for (const width of WIDTHS) {
      mountAtInnerWidth(
        width,
        <>
          <SettingsInput
            label="Benutzeroberflächen-Schriftart"
            hint="Wird für Menüs, Beschriftungen und Texte der Benutzeroberfläche verwendet"
            initialValue=""
            onChangeText={noop}
            testID="german-font-row"
          />
          <SettingsInput
            label="Шрифт пользовательского интерфейса"
            hint="Используется для меню, заголовков и элементов интерфейса"
            initialValue=""
            onChangeText={noop}
            testID="russian-font-row"
          />
          <SettingsRow
            label="Collapse tool calls"
            hint="Choose when tool calls fold"
            testID="long-dropdown-row"
          >
            <DropdownMenu>
              <DropdownTrigger>
                Always collapse completed tool calls and hide long output details
              </DropdownTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem selected onSelect={noop}>
                  Always collapse completed tool calls and hide long output details
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingsRow>
        </>,
      );

      for (const id of ["german-font-row", "russian-font-row", "long-dropdown-row"]) {
        assertNoOverlapOrOverflow(id);
        expect(rowMetrics(id).leadRect.width).toBeGreaterThanOrEqual(120);
      }
    }
  });

  it("keeps the leading icon attached to its label when the control wraps", () => {
    mountAtInnerWidth(
      324,
      <SettingsRow
        leading={LEADING_ICON}
        label="Custom font"
        hint="Used in this profile"
        controlLayout="fill"
        testID="leading-wrap-row"
      >
        <FormTextInput initialValue="" onChangeText={noop} placeholder="Inter, sans-serif" />
      </SettingsRow>,
    );

    assertNoOverlapOrOverflow("leading-wrap-row");
    expect(isWrapped("leading-wrap-row")).toBe(true);
    const iconRect = element("leading-icon").getBoundingClientRect();
    const labelRect = textNode("leading-wrap-row", "Custom font").getBoundingClientRect();
    const { controlRect } = rowMetrics("leading-wrap-row");
    expect(labelRect.left).toBeGreaterThan(iconRect.right);
    expect(Math.abs(iconRect.top - labelRect.top)).toBeLessThan(24);
    expect(controlRect!.top).toBeGreaterThanOrEqual(iconRect.bottom - 1);
  });

  it("keeps a label accessory beside a multi-line title instead of stranding it on an orphan line", () => {
    mountAtInnerWidth(
      324,
      <SettingsSwitch
        label="Resume interrupted agents after restart"
        labelAccessory={INFO_TIP_ACCESSORY}
        hint="Automatically send a resume prompt to interrupted agents when the host restarts"
        value={false}
        onValueChange={noop}
        testID="info-tip-row"
      />,
    );

    assertNoOverlapOrOverflow("info-tip-row");
    expect(isWrapped("info-tip-row")).toBe(false);
    const titleRect = textNode(
      "info-tip-row",
      "Resume interrupted agents after restart",
    ).getBoundingClientRect();
    const accessoryRect = element("info-tip-accessory").getBoundingClientRect();
    expect(accessoryRect.left).toBeGreaterThanOrEqual(titleRect.right - 2);
    expect(accessoryRect.top).toBeLessThan(titleRect.bottom);
    expect(accessoryRect.bottom).toBeGreaterThan(titleRect.top);
  });

  it("draws each link under the hint, side by side on the hint's left rail", () => {
    mountAtInnerWidth(
      414,
      <SettingsRow
        label="Release channel"
        hint="Built from main on days it changes. Things may break."
        links={ROW_LINKS}
        testID="links-row"
      />,
    );

    assertNoOverlapOrOverflow("links-row");
    const hintRect = textNode(
      "links-row",
      "Built from main on days it changes. Things may break.",
    ).getBoundingClientRect();
    const reportRect = element("row-link-report").getBoundingClientRect();
    const changesRect = element("row-link-changes").getBoundingClientRect();
    expect(reportRect.top).toBeGreaterThanOrEqual(hintRect.bottom);
    expect(Math.abs(reportRect.left - hintRect.left)).toBeLessThanOrEqual(1);
    expect(changesRect.left).toBeGreaterThan(reportRect.right);
    expect(Math.abs(changesRect.top - reportRect.top)).toBeLessThanOrEqual(1);
  });
});

const ROW_LINKS = [
  { href: "https://example.com/report", label: "Report an issue", testID: "row-link-report" },
  { href: "https://example.com/changes", label: "View changes", testID: "row-link-changes" },
];

const INLINE_GROUP_STYLE = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
const ICON_BOX_STYLE = { width: 16, height: 16 } as const;
const INFO_TIP_STYLE = { width: 16, height: 16 } as const;
const WIDE_INTRINSIC_STYLE = { width: 220, height: 32 } as const;
const LEADING_ICON = <View style={ICON_BOX_STYLE} testID="leading-icon" />;
const INFO_TIP_ACCESSORY = <View style={INFO_TIP_STYLE} testID="info-tip-accessory" />;
const WIDE_INTRINSIC_CONTROL = (
  <View style={WIDE_INTRINSIC_STYLE} testID="wide-intrinsic-control" />
);
