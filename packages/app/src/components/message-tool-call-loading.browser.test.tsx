import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToolCall } from "@/components/message";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { ToolCallExpansionContext } from "@/tool-calls/expansion-context";
import { createToolCallExpansion } from "@/tool-calls/expansion";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;
const expansion = createToolCallExpansion();
const shellDetail = { type: "shell", command: "ls" } as const;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** The web badge animates the label with a keyframe animation while it reads as loading. */
function shimmerCount(): number {
  return [...container.querySelectorAll("*")].filter(
    (element) => getComputedStyle(element).animationName === "paseo-toolcall-shimmer",
  ).length;
}

function badgeText(): string {
  return container.querySelector('[data-testid="tool-call-badge"]')?.textContent ?? "";
}

it("a running tool call outside the active turn keeps its row but does not animate", () => {
  act(() =>
    root.render(
      <ToolCallSheetProvider>
        <ToolCallExpansionContext.Provider value={expansion}>
          <ToolCall
            itemId="call-1"
            toolName="bash"
            status="running"
            detail={shellDetail}
            animateLoading={false}
          />
        </ToolCallExpansionContext.Provider>
      </ToolCallSheetProvider>,
    ),
  );
  const settledText = badgeText();
  // The shimmer draws a second copy of the label over it, so compare the single settled copy
  // with the label a completed call shows.
  expect(settledText).toContain("Shell");
  expect(shimmerCount()).toBe(0);

  act(() =>
    root.render(
      <ToolCallSheetProvider>
        <ToolCallExpansionContext.Provider value={expansion}>
          <ToolCall
            itemId="call-1"
            toolName="bash"
            status="running"
            detail={shellDetail}
            animateLoading
          />
        </ToolCallExpansionContext.Provider>
      </ToolCallSheetProvider>,
    ),
  );
  expect(shimmerCount()).toBeGreaterThan(0);
  // The label stays; the animated copy is drawn on top of it.
  expect(badgeText().startsWith(settledText)).toBe(true);
});
