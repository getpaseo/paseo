import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { presentQueue } from "./view";

function item(id: string, patch: Partial<PaseoAgentQueueItem> = {}): PaseoAgentQueueItem {
  return {
    id,
    seq: 1,
    enqueuedAt: "2026-11-30T00:00:00.000Z",
    text: `message ${id}`,
    sender: { kind: "user" },
    held: false,
    state: "queued",
    ...patch,
  };
}

function present(
  items: PaseoAgentQueueItem[],
  options: { held?: boolean; busy?: string[]; titles?: Record<string, string> } = {},
) {
  return presentQueue(
    {
      status: "ready",
      held: options.held ?? false,
      items,
      busy: new Set(options.busy),
    },
    {
      t: i18n.t,
      agentTitle: (agentId) => options.titles?.[agentId] ?? null,
      providerLabel: (provider) => provider.toUpperCase(),
    },
  );
}

describe("presentQueue", () => {
  it("lists a user message with its attachments and lets it be edited", () => {
    const queue = present([
      item("a", {
        text: "line one\nline two",
        attachments: [
          {
            type: "uploaded_file",
            id: "upload-1",
            fileName: "photo.png",
            mimeType: "image/png",
            size: 1,
            path: "/tmp/photo.png",
            role: "image",
          },
        ],
      }),
    ]);

    expect(queue.rows).toEqual([
      {
        id: "a",
        icon: null,
        label: null,
        preview: "line one\nline two",
        attachmentLabel: "1 attachment",
        switchLabel: null,
        canEdit: true,
        disabled: false,
      },
    ]);
  });

  it("says which provider a queued message switches the chat to", () => {
    const [row] = present([item("a", { providerSwitch: { provider: "codex" } })]).rows;

    expect(row).toMatchObject({ switchLabel: "Switches to CODEX" });
  });

  it("names the agent that sent a message and does not offer Edit", () => {
    const sender = { kind: "agent_message" as const, agentId: "child", title: "Old title" };
    const [row] = present([item("a", { sender })], { titles: { child: "Reviewer" } }).rows;

    expect(row).toMatchObject({ icon: "agent", label: "Sent by Reviewer", canEdit: false });
  });

  it("falls back to the title the host recorded, then to the agent id", () => {
    const rows = present([
      item("a", { sender: { kind: "agent_message", agentId: "one", title: "Recorded" } }),
      item("b", { sender: { kind: "agent_message", agentId: "two" } }),
    ]).rows;

    expect(rows.map((row) => row.label)).toEqual(["Sent by Recorded", "Sent by two"]);
  });

  it("labels each agent notification with what happened", () => {
    const events = ["finished", "errored", "permission-required", "closed"] as const;
    const rows = present(
      events.map((event) =>
        item(event, {
          text: "Agent child (Builder) finished.\n\n<agent-response>\nDone\n</agent-response>",
          sender: { kind: "agent_notification", agentId: "child", title: "Builder", event },
        }),
      ),
    ).rows;

    expect(rows.map((row) => row.label)).toEqual([
      "Builder finished",
      "Builder errored",
      "Builder needs permission",
      "Builder closed",
    ]);
    expect(rows[0]).toMatchObject({
      icon: "agent",
      canEdit: false,
      preview: "Agent child (Builder) finished. <agent-response> Done </agent-response>",
    });
  });

  it("shows a change request update with its URL, named for the forge", () => {
    const rows = present([
      item("pr", {
        sender: { kind: "change_request_update", url: "https://github.com/acme/app/pull/4" },
      }),
      item("mr", {
        sender: {
          kind: "change_request_update",
          url: "https://gitlab.com/acme/app/-/merge_requests/4",
        },
      }),
    ]).rows;

    expect(rows).toMatchObject([
      {
        icon: "change_request",
        label: "PR update",
        preview: "https://github.com/acme/app/pull/4",
        canEdit: false,
      },
      { icon: "change_request", label: "MR update" },
    ]);
  });

  it("shows a system origin sender with its label and preview", () => {
    const rows = present([
      item("sys-1", {
        text: "  load spike\n\ncheck host  ",
        sender: { kind: "system", label: "load-watch" },
      }),
    ]).rows;
    expect(rows).toMatchObject([
      {
        icon: "agent",
        label: "load-watch",
        preview: "load spike check host",
        canEdit: false,
      },
    ]);
  });

  it("disables a row that is dispatching or already running a command", () => {
    const rows = present([item("a", { state: "dispatching" }), item("b"), item("c")], {
      busy: ["b"],
    }).rows;

    expect(rows.map((row) => row.disabled)).toEqual([true, true, false]);
  });

  it("says the queue is paused without naming a cause", () => {
    expect(present([item("a", { held: true })], { held: true }).notice).toBe(
      "Queue paused until you send a message",
    );
    expect(present([item("a")]).notice).toBeNull();
    expect(present([], { held: true }).notice).toBeNull();
  });

  it("hides only dispatching rows whose ids are in deliveredIds and never hides handed-back queued rows", () => {
    // Dispatching row already committed to the live timeline hides together with the paused notice.
    const dispatchingDelivered = presentQueue(
      {
        status: "ready",
        held: true,
        items: [
          item("a", { state: "dispatching", held: true }),
          item("b", { seq: 2, state: "queued", held: true }),
        ],
        busy: new Set(),
      },
      {
        t: i18n.t,
        agentTitle: () => null,
        providerLabel: (provider) => provider.toUpperCase(),
        deliveredIds: new Set(["a"]),
      },
    );
    expect(dispatchingDelivered.rows.map((row) => row.id)).toEqual(["b"]);
    expect(dispatchingDelivered.notice).toBeNull();

    // A row handed back to `state: "queued"` after a failed or stopped startTurn stays visible
    // with the paused notice even if its id appeared in the timeline.
    const handedBack = presentQueue(
      {
        status: "ready",
        held: true,
        items: [item("a", { state: "queued", held: true })],
        busy: new Set(),
      },
      {
        t: i18n.t,
        agentTitle: () => null,
        providerLabel: (provider) => provider.toUpperCase(),
        deliveredIds: new Set(["a"]),
      },
    );
    expect(handedBack.rows.map((row) => row.id)).toEqual(["a"]);
    expect(handedBack.notice).toBe("Queue paused until you send a message");
  });
});
