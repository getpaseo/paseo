import { describe, expect, it } from "vitest";
import type { SessionState } from "@/stores/session-store";
import { collectSessionsUserImageIds } from "./index";

type StreamItem = SessionState["agentStreamTail"] extends Map<string, (infer T)[]> ? T : never;

function makeUserMessage(id: string, imageIds?: string[]): StreamItem {
  return {
    kind: "user_message",
    id,
    text: "hello",
    timestamp: new Date(1),
    ...(imageIds
      ? {
          images: imageIds.map((imageId) => ({
            id: imageId,
            mimeType: "image/png",
            storageType: "desktop-file" as const,
            storageKey: `/tmp/${imageId}.png`,
            createdAt: 1,
          })),
        }
      : {}),
  } as StreamItem;
}

function makeAssistantMessage(id: string): StreamItem {
  return {
    kind: "assistant_message",
    id,
    text: "world",
    timestamp: new Date(2),
  } as StreamItem;
}

describe("draft-store attachment GC stream collection", () => {
  it("collects user image IDs across tail and head streams and stays accurate across immutable updates", () => {
    const streamA1 = [
      makeUserMessage("u1", ["img-tail-1", "img-tail-2"]),
      makeAssistantMessage("a1"),
    ];
    const streamA2 = [makeUserMessage("u2")];
    const headA1 = [makeUserMessage("u3", ["img-head-1"])];

    const session1 = {
      agentStreamTail: new Map<string, StreamItem[]>([
        ["agent-1", streamA1],
        ["agent-2", streamA2],
      ]),
      agentStreamHead: new Map<string, StreamItem[]>([["agent-1", headA1]]),
    };
    const sessions1 = { server1: session1 };

    const first = new Set<string>();
    collectSessionsUserImageIds(sessions1, first);
    expect([...first].sort()).toEqual(["img-head-1", "img-tail-1", "img-tail-2"]);

    // Repeated call with identical sessions reference hits cache and yields identical set.
    const second = new Set<string>();
    collectSessionsUserImageIds(sessions1, second);
    expect([...second].sort()).toEqual(["img-head-1", "img-tail-1", "img-tail-2"]);

    // Updating one agent's tail stream adds the new image while keeping unchanged streams cached.
    const streamA2Updated = [...streamA2, makeUserMessage("u4", ["img-tail-3"])];
    const sessions2 = {
      server1: {
        agentStreamTail: new Map(session1.agentStreamTail).set("agent-2", streamA2Updated),
        agentStreamHead: session1.agentStreamHead,
      },
    };
    const third = new Set<string>();
    collectSessionsUserImageIds(sessions2, third);
    expect([...third].sort()).toEqual(["img-head-1", "img-tail-1", "img-tail-2", "img-tail-3"]);

    // Removing a stream head drops its image IDs on the next GC scan.
    const sessions3 = {
      server1: {
        agentStreamTail: sessions2.server1.agentStreamTail,
        agentStreamHead: new Map<string, StreamItem[]>(),
      },
    };
    const fourth = new Set<string>();
    collectSessionsUserImageIds(sessions3, fourth);
    expect([...fourth].sort()).toEqual(["img-tail-1", "img-tail-2", "img-tail-3"]);
  });

  it("retains server-scoped daemon upload IDs when sessions share a cached stream", () => {
    const sharedStream = new Map([
      [
        "agent-1",
        [
          {
            kind: "user_message",
            images: [{ id: "upload-1", storageType: "daemon-upload" as const }],
          },
        ],
      ],
    ]);
    const session = { agentStreamTail: sharedStream, agentStreamHead: new Map() };

    const first = new Set<string>();
    collectSessionsUserImageIds({ server1: session }, first);
    expect([...first].sort()).toEqual(["daemon-upload-server1-upload-1", "upload-1"]);

    const second = new Set<string>();
    collectSessionsUserImageIds({ server2: session }, second);
    expect([...second].sort()).toEqual(["daemon-upload-server2-upload-1", "upload-1"]);
  });

  it("handles empty sessions and streams with no images", () => {
    const empty = new Set<string>();
    collectSessionsUserImageIds({}, empty);
    expect(empty.size).toBe(0);

    const noImages = new Set<string>();
    collectSessionsUserImageIds(
      {
        server1: {
          agentStreamTail: new Map([["a1", [makeAssistantMessage("m1"), makeUserMessage("m2")]]]),
          agentStreamHead: new Map(),
        },
      },
      noImages,
    );
    expect(noImages.size).toBe(0);
  });
});
