import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { MessageAuthor, MessagePreview } from "./index";

// The avatar fetches through host query state; the badge under test does not depend on it.
vi.mock("@/accounts", () => ({
  HostAccountAvatar: ({ label }: { label: string }) => <span>{label.slice(0, 1)}</span>,
}));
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

describe("MessageAuthor plugin badge", () => {
  function renderAuthor(author: Parameters<typeof MessageAuthor>[0]["author"]) {
    act(() => root.render(<MessageAuthor serverId="srv-1" author={author} />));
  }

  it("draws a Plugin badge for a plugin author", () => {
    renderAuthor({
      accountId: "plugin:paseo-duplex-voice",
      label: "Duplex Voice",
      avatarRevision: null,
      kind: "plugin",
      pluginId: "paseo-duplex-voice",
    });

    expect(view().getByTestId("user-message-author-plugin-badge").textContent).toBe("Plugin");
    expect(view().getByText("Duplex Voice")).toBeTruthy();
  });

  it("draws no badge for a human author", () => {
    renderAuthor({ accountId: "owner", label: "Mo", avatarRevision: null });

    expect(view().queryByTestId("user-message-author-plugin-badge")).toBeNull();
    expect(view().getByText("Mo")).toBeTruthy();
  });
});
