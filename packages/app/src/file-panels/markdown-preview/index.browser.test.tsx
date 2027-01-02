import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileMarkdownPreview } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderedLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

it("joins hard-wrapped lines into a paragraph and keeps explicit line breaks", async () => {
  container = document.createElement("div");
  container.style.width = "900px";
  document.body.appendChild(container);
  root = createRoot(container);
  const source = [
    "This paragraph is wrapped by hand",
    "at a short column, so it should",
    "read as one sentence.",
    "",
    "Two spaces  ",
    "break here.",
  ].join("\n");

  await act(async () => {
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <FileMarkdownPreview source={source} filePath="wrap.md" />
      </QueryClientProvider>,
    );
  });

  await vi.waitFor(() => {
    expect(renderedLines(container!.innerText)).toEqual([
      "This paragraph is wrapped by hand at a short column, so it should read as one sentence.",
      "Two spaces",
      "break here.",
    ]);
  });
});
