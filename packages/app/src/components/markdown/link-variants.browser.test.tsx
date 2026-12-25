import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import {
  EnrichedMarkdownText,
  preloadMarkdownParser,
  type MarkdownStyle,
} from "react-native-enriched-markdown";
import { normalizeLinkContextMenuItems } from "react-native-enriched-markdown/lib/module/linkContextMenuUtils";
import { afterEach, beforeEach, expect, it } from "vitest";

const RED = "rgb(255, 0, 0)";
const BLUE = "rgb(0, 0, 255)";
const MARKDOWN = "[guide](https://example.com/docs/guide)";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await preloadMarkdownParser();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

function renderLinkColor(markdownStyle: MarkdownStyle): string {
  flushSync(() => {
    root.render(<EnrichedMarkdownText markdown={MARKDOWN} markdownStyle={markdownStyle} />);
  });
  return getComputedStyle(container.querySelector("a")!).color;
}

it("applies the first declared pattern that matches, even when a later one is longer", () => {
  const color = renderLinkColor({
    linkVariants: { docs: { color: RED }, "example\\.com/docs": { color: BLUE } },
  });

  expect(color).toBe(RED);
});

it("applies the first declared pattern that matches, even when a later one is shorter", () => {
  const color = renderLinkColor({
    linkVariants: { "example\\.com/docs/guide": { color: BLUE }, guide: { color: RED } },
  });

  expect(color).toBe(BLUE);
});

it("restyles a mounted link when the same patterns are declared in another order", () => {
  const host = { color: RED };
  const path = { color: BLUE };

  expect(renderLinkColor({ linkVariants: { "example\\.com": host, "/docs/": path } })).toBe(RED);
  expect(renderLinkColor({ linkVariants: { "/docs/": path, "example\\.com": host } })).toBe(BLUE);
});

it("hands native the link menus longest pattern first, whatever order they are declared in", () => {
  const onPress = () => {};

  const menus = normalizeLinkContextMenuItems({
    "example\\.com": [{ text: "Open", onPress }],
    "example\\.com/docs": [{ text: "Copy path", onPress }],
  });

  expect(menus.map((menu) => menu.pattern)).toEqual(["example\\.com/docs", "example\\.com"]);
});
