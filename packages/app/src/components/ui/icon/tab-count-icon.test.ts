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

describe("TabCountIcon and sidebar SVG geometry", () => {
  it("shares one rounded-frame <svg> and <rect> geometry across TabCountIcon, sidebar-left, and sidebar-right", async () => {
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
        size: c.size,
        strokeWidth: c.strokeWidth,
        tabCountMarkup: renderToStaticMarkup(
          <LucideProvider strokeWidth={c.strokeWidth}>
            <TabCountIcon count={c.count} size={c.size} />
          </LucideProvider>,
        ),
        sidebarLeftMarkup: renderToStaticMarkup(
          <LucideProvider strokeWidth={c.strokeWidth}>
            <Icon name="sidebar-left" size={c.size} />
          </LucideProvider>,
        ),
        sidebarRightMarkup: renderToStaticMarkup(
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
      size: number;
      strokeWidth: number;
      tabCountMarkup: string;
      sidebarLeftMarkup: string;
      sidebarRightMarkup: string;
    }>;

    for (const entry of rendered) {
      const tabSvg = readTagAttributes(entry.tabCountMarkup, "svg");
      const leftSvg = readTagAttributes(entry.sidebarLeftMarkup, "svg");
      const rightSvg = readTagAttributes(entry.sidebarRightMarkup, "svg");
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
        expect(tabSvg[attr], `${entry.label} left svg.${attr}`).toBe(leftSvg[attr]);
        expect(tabSvg[attr], `${entry.label} right svg.${attr}`).toBe(rightSvg[attr]);
      }
      expect(tabSvg.width, `${entry.label} svg.width`).toBe(String(entry.size));
      expect(tabSvg.height, `${entry.label} svg.height`).toBe(String(entry.size));
      expect(tabSvg["stroke-width"], `${entry.label} svg.stroke-width`).toBe(
        String(entry.strokeWidth),
      );

      const tabRect = readTagAttributes(entry.tabCountMarkup, "rect");
      const leftRect = readTagAttributes(entry.sidebarLeftMarkup, "rect");
      const rightRect = readTagAttributes(entry.sidebarRightMarkup, "rect");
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
        expect(tabRect[attr], `${entry.label} left rect.${attr}`).toBe(leftRect[attr]);
        expect(tabRect[attr], `${entry.label} right rect.${attr}`).toBe(rightRect[attr]);
      }

      expect(tabRect.x, `${entry.label} rect.x`).toBe("3.5");
      expect(tabRect.y, `${entry.label} rect.y`).toBe("3.5");
      expect(tabRect.width, `${entry.label} rect.width`).toBe("17");
      expect(tabRect.height, `${entry.label} rect.height`).toBe("17");
      expect(Number(tabRect.rx), `${entry.label} rect.rx`).toBeGreaterThanOrEqual(3);
      expect(tabRect.rx, `${entry.label} rect.rx exact`).toBe("3.75");
      expect(tabRect["stroke-width"], `${entry.label} rect.stroke-width`).toBe(
        String(entry.strokeWidth),
      );

      const leftLine = readTagAttributes(entry.sidebarLeftMarkup, "line");
      const rightLine = readTagAttributes(entry.sidebarRightMarkup, "line");
      const rectX = Number(tabRect.x);
      const rectY = Number(tabRect.y);
      const rectW = Number(tabRect.width);
      const rectH = Number(tabRect.height);
      const rectRx = Number(tabRect.rx);

      expect(leftLine.x1).toBe("9.25");
      expect(leftLine.x2).toBe("9.25");
      expect(leftLine.y1).toBe(String(rectY));
      expect(leftLine.y2).toBe(String(rectY + rectH));
      expect(leftLine["stroke-width"], `${entry.label} left line.stroke-width`).toBe(
        String(entry.strokeWidth),
      );
      expect(Number(leftLine.x1)).toBeGreaterThan(rectX + rectRx);

      expect(rightLine.x1).toBe("14.75");
      expect(rightLine.x2).toBe("14.75");
      expect(rightLine.y1).toBe(String(rectY));
      expect(rightLine.y2).toBe(String(rectY + rectH));
      expect(rightLine["stroke-width"], `${entry.label} right line.stroke-width`).toBe(
        String(entry.strokeWidth),
      );
      expect(Number(rightLine.x1)).toBeLessThan(rectX + rectW - rectRx);
      expect(Number(leftLine.x1) + Number(rightLine.x1)).toBe(24);
      expect(entry.tabCountMarkup).not.toContain("<line");
    }

    expect(rendered[0].tabCountMarkup).toContain(">1<");
    expect(rendered[1].tabCountMarkup).toContain(">12<");
    expect(rendered[2].tabCountMarkup).toContain(">99+<");
  });
});
