import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { MessagePreview } from "./index";
import { createUserMessageExpansion, type UserMessageExpansion } from "./expansion";
import { UserMessageExpansionContext } from "./expansion-context";

// Load translations so the toggle exposes its real accessible name.
void testI18n;

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  container.style.width = "400px";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const longText = Array.from({ length: 60 }, (_, line) => `Line ${line + 1}`).join("\n");
const preLine = { whiteSpace: "pre-line" } as const;
const view = () => within(container);

function renderMessage(expansion: UserMessageExpansion) {
  act(() =>
    root.render(
      <UserMessageExpansionContext.Provider value={expansion}>
        <MessagePreview itemId="message-1">
          <span style={preLine}>{longText}</span>
        </MessagePreview>
      </UserMessageExpansionContext.Provider>,
    ),
  );
}

async function waitForLayout() {
  await act(async () => {
    for (let frame = 0; frame < 2; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
}

describe("long user message preview", () => {
  it("commits the control with the mount, so the first frame is the settled one", async () => {
    renderMessage(createUserMessageExpansion());

    // Nothing has painted yet: whatever is in the DOM now is the first frame.
    expect(view().getByRole("button", { name: "Show more" })).toBeTruthy();
    const firstFrameHeight = container.getBoundingClientRect().height;

    await waitForLayout();
    expect(view().getByRole("button", { name: "Show more" })).toBeTruthy();
    expect(container.getBoundingClientRect().height).toBe(firstFrameHeight);
  });

  it("paints the user's expanded choice when the row remounts", async () => {
    const expansion = createUserMessageExpansion();
    renderMessage(expansion);
    act(() => view().getByRole("button", { name: "Show more" }).click());
    await waitForLayout();
    const expandedHeight = container.getBoundingClientRect().height;

    act(() => root.render(null));
    renderMessage(expansion);

    expect(view().getByRole("button", { name: "Show less" })).toBeTruthy();
    expect(container.getBoundingClientRect().height).toBe(expandedHeight);
  });
});

it("lays out the collapsed row at its final height before measuring the prompt", () => {
  let firstHeight = 0;
  const expansion = createUserMessageExpansion();
  function Body() {
    React.useLayoutEffect(() => {
      firstHeight = container.getBoundingClientRect().height;
    }, []);
    return <span style={preLine}>{longText}</span>;
  }
  act(() =>
    root.render(
      <UserMessageExpansionContext.Provider value={expansion}>
        <MessagePreview itemId="message-1">
          <Body />
        </MessagePreview>
      </UserMessageExpansionContext.Provider>,
    ),
  );
  expect(view().getByRole("button", { name: "Show more" })).toBeTruthy();
  expect(container.getBoundingClientRect().height).toBe(firstHeight);
});

it("tracks wrapping and replacement without reserving control space for short text", async () => {
  const expansion = createUserMessageExpansion();
  function render(text: string) {
    act(() =>
      root.render(
        <UserMessageExpansionContext.Provider value={expansion}>
          <MessagePreview itemId="message-1">
            <span>{text}</span>
          </MessagePreview>
        </UserMessageExpansionContext.Provider>,
      ),
    );
  }
  render("word ".repeat(80));
  expect(view().queryByRole("button")).toBeNull();
  container.style.width = "90px";
  await waitForLayout();
  act(() => view().getByRole("button", { name: "Show more" }).click());
  act(() => view().getByRole("button", { name: "Show less" }).click());
  expect(view().getByRole("button", { name: "Show more" })).toBeTruthy();
  render("short");
  await waitForLayout();
  expect(view().queryByRole("button")).toBeNull();
  expect(container.clientHeight).toBe(view().getByText("short").offsetHeight);
});

it("mounts the measured preview control with the prompt on a revisit and corrects a stale hint", () => {
  const expansion = createUserMessageExpansion();
  const firstLayout: boolean[] = [];
  function Body({ text }: { text: string }) {
    React.useLayoutEffect(() => {
      firstLayout.push(view().queryByRole("button", { name: "Show more" }) !== null);
    }, []);
    return <span style={preLine}>{text}</span>;
  }
  function visit(text: string) {
    act(() => root.render(null));
    act(() =>
      root.render(
        <UserMessageExpansionContext.Provider value={expansion}>
          <MessagePreview itemId="revisited-prompt">
            <Body text={text} />
          </MessagePreview>
        </UserMessageExpansionContext.Provider>,
      ),
    );
  }
  visit(longText);
  visit(longText);
  expect(firstLayout).toEqual([false, true]);
  visit("small");
  expect(view().queryByRole("button", { name: "Show more" })).toBeNull();
});
