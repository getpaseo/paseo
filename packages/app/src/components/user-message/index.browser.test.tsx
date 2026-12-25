import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n as testI18n } from "@/i18n/i18next";
import { ComposerQueueTrack } from "@/composer/queue/track";
import { useSessionStore } from "@/stores/session-store";
import { createTestIdleAgent } from "@/test/agent";
import { MessagePreview, MessageSender } from "./index";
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

function messageSender(host: string, title: string | null) {
  return { id: "sender", title: title ?? undefined, serverId: host === "local" ? undefined : host };
}

let sender: ReturnType<typeof messageSender>;
vi.mock("@/agent-queue", () => ({
  useAgentQueue: () => {
    const item = {
      id: "queued",
      text: "Hello",
      sender: {
        kind: "agent_message",
        agentId: sender.id,
        title: sender.title,
        serverId: sender.serverId,
      },
    };
    return { model: {}, queue: { status: "ready", items: [item], busy: new Set() } };
  },
}));

describe("Sent by in the bubble and composer queue", () => {
  afterEach(() => useSessionStore.setState({ sessions: {} }));

  it.each([
    { name: "other workspace", title: "Renamed", expected: "Renamed" },
    { name: "trimmed title", title: "  Renamed  ", expected: "Renamed" },
    {
      name: "other host",
      host: "remote",
      recipientWorkspace: "shared",
      title: "Remote",
      expected: "Remote",
    },
    { name: "same workspace", recipientWorkspace: "shared", title: "Renamed", expected: "Agent" },
    { name: "unknown recipient", recipientWorkspace: null, title: "Renamed", expected: "Agent" },
    { name: "null title", title: null, expected: "Agent" },
    { name: "empty title", title: "", expected: "Agent" },
    { name: "blank title", title: "  ", expected: "Agent" },
    { name: "unloaded workspace", expected: "Agent" },
    { name: "unloaded agent", missingAgent: true, expected: "Recorded" },
    { name: "no recorded title", missingAgent: true, recorded: null, expected: "sender" },
  ])(
    "$name",
    ({
      host = "local",
      recipientWorkspace = "other",
      title,
      missingAgent,
      recorded = "Recorded",
      expected,
    }) => {
      const store = useSessionStore.getState();
      store.initializeSession("local", null);
      if (host !== "local") store.initializeSession(host, null);
      if (recipientWorkspace) {
        const recipient = createTestIdleAgent({
          serverId: "local",
          id: "recipient",
          workspaceId: recipientWorkspace,
          title: "Recipient",
        });
        store.setAgentDetails("local", new Map([[recipient.id, recipient]]));
      }
      if (!missingAgent) {
        const agent = createTestIdleAgent({
          serverId: host,
          id: "sender",
          workspaceId: "shared",
          title: "Agent",
        });
        store.setAgents(host, new Map([[agent.id, agent]]));
      }
      if (title !== undefined) {
        store.setWorkspaces(
          host,
          new Map([
            [
              "shared",
              {
                id: "shared",
                title,
                name: "Directory",
                workspaceDirectory: "/repo/path",
                projectId: null,
                projectDisplayName: null,
                projectKind: null,
                projectRootPath: null,
                workspaceKind: "worktree",
                createdAt: null,
                lastUserMessageAt: null,
                status: "done",
                statusEnteredAt: null,
                archivingAt: null,
                diffStat: null,
                scripts: [],
              },
            ],
          ]),
        );
      }
      sender = messageSender(host, recorded);
      act(() =>
        root.render(
          <>
            <MessageSender sender={sender} serverId="local" recipientAgentId="recipient" />
            <ComposerQueueTrack
              serverId="local"
              agentId="recipient"
              sendBehavior="queue"
              providerLabel={String}
              onRestore={vi.fn()}
              onAlreadySending={vi.fn()}
              onError={vi.fn()}
            />
          </>,
        ),
      );
      expect(
        view().getAllByText(`Sent by ${expected}`, { collapseWhitespace: false, trim: false }),
      ).toHaveLength(2);
    },
  );
});
