import { describe, expect, it } from "vitest";
import { renderWebProbe } from "@/components/icons/test-web-probe";
import { formatTabCount } from "./tab-count-icon";

function readTagAttributes(markup: string, tagName: string): Record<string, string> {
  const tagMatch = markup.match(new RegExp(`<${tagName}\\b([^>]*)/?>`));
  if (!tagMatch) {
    throw new Error(`Expected <${tagName}> in markup: ${markup}`);
  }
  const attrs: Record<string, string> = {};
  for (const [, name, value] of tagMatch[1].matchAll(/([\w:-]+)="([^"]*)"/g)) {
    attrs[name] = value;
  }
  return attrs;
}

describe("formatTabCount", () => {
  it("formats zero, single-digit, double-digit, and overflow counts", () => {
    expect(formatTabCount(0)).toBe("0");
    expect(formatTabCount(1)).toBe("1");
    expect(formatTabCount(9)).toBe("9");
    expect(formatTabCount(12)).toBe("12");
    expect(formatTabCount(99)).toBe("99");
    expect(formatTabCount(100)).toBe("99+");
    expect(formatTabCount(250)).toBe("99+");
    expect(formatTabCount(-3)).toBe("0");
    expect(formatTabCount(Number.NaN)).toBe("0");
  });
});

describe("TabCountIcon SVG geometry", () => {
  it("matches Lucide PanelRight's real <svg> and <rect> geometry across sizes and strokes", async () => {
    const result = await renderWebProbe(`
      import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import "@/styles/unistyles";
      import { LucideProvider } from "lucide-react-native/context";
      import { Icon, TabCountIcon } from "@/components/ui/icon";


      const cases = [
        { label: "touch-pill", size: 24, strokeWidth: 1.75, count: 1 },
        { label: "pointer-narrow", size: 16, strokeWidth: 1.75, count: 12 },
        { label: "pointer-wide", size: 16, strokeWidth: 1.5, count: 120 },
      ];

      const output = cases.map((c) => ({
        label: c.label,
        tabCountMarkup: renderToStaticMarkup(
          <LucideProvider strokeWidth={c.strokeWidth}>
            <TabCountIcon count={c.count} size={c.size} />
          </LucideProvider>,
        ),
        panelRightMarkup: renderToStaticMarkup(
          <LucideProvider strokeWidth={c.strokeWidth}>
            <Icon name="sidebar-right" size={c.size} />
          </LucideProvider>,
        ),
      }));

      process.stdout.write(JSON.stringify(output));
    `);

    expect(result.status, result.stderr).toBe(0);
    const rendered = JSON.parse(result.stdout) as Array<{
      label: string;
      tabCountMarkup: string;
      panelRightMarkup: string;
    }>;

    for (const entry of rendered) {
      const tabSvg = readTagAttributes(entry.tabCountMarkup, "svg");
      const panelSvg = readTagAttributes(entry.panelRightMarkup, "svg");
      for (const attr of [
        "width",
        "height",
        "viewBox",
        "fill",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
      ]) {
        expect(tabSvg[attr], `${entry.label} svg.${attr}`).toBe(panelSvg[attr]);
      }

      const tabRect = readTagAttributes(entry.tabCountMarkup, "rect");
      const panelRect = readTagAttributes(entry.panelRightMarkup, "rect");
      for (const attr of [
        "x",
        "y",
        "width",
        "height",
        "rx",
        "fill",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
      ]) {
        expect(tabRect[attr], `${entry.label} rect.${attr}`).toBe(panelRect[attr]);
      }
    }

    expect(rendered[0].tabCountMarkup).toContain(">1<");
    expect(rendered[1].tabCountMarkup).toContain(">12<");
    expect(rendered[2].tabCountMarkup).toContain(">99+<");
  });
});
