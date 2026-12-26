import { expect, vi } from "vitest";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { playPiEvents, replayPiMessages, type PiCapture } from "../test-utils/capture-playback.js";

export async function verifySubagentFixture(
  fixture: PiCapture,
): Promise<Extract<AgentStreamEvent, { type: "provider_subagent" }>[]> {
  const live = await playPiEvents(fixture.events);
  const replay = await replayPiMessages(fixture.messages);
  const replaySubagents = replay.filter((event) => event.type === "provider_subagent");
  await vi.waitFor(() => {
    expect(live.filter((event) => event.type === "provider_subagent")).toEqual(replaySubagents);
  });
  for (const message of fixture.messages) {
    if (message.role !== "custom" || typeof message.content !== "string") continue;
    for (const events of [live, replay]) {
      const tools = events.flatMap((event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.detail.type === "plain_text" &&
        event.item.detail.text === message.content
          ? [event.item]
          : [],
      );
      expect(tools).toEqual(
        message.display === false
          ? []
          : [
              {
                type: "tool_call",
                callId: expect.stringMatching(/^pi-custom-/),
                name: message.customType ?? "custom-message",
                status: "completed",
                detail: {
                  type: "plain_text",
                  text: message.content,
                },
                metadata: {
                  synthetic: true,
                  customType: message.customType ?? "custom-message",
                  ...(message.details === undefined ? {} : { details: message.details }),
                },
                error: null,
              },
            ],
      );
      expect(
        events.filter(
          (event) =>
            event.type === "timeline" &&
            event.item.type === "assistant_message" &&
            event.item.text === message.content,
        ),
      ).toEqual([]);
    }
  }
  const liveSubagents = live.filter((event) => event.type === "provider_subagent");
  const firstTimeline = liveSubagents.findIndex((event) => event.event.type === "timeline");
  if (firstTimeline !== -1) {
    expect(
      liveSubagents.slice(0, firstTimeline).some((event) => event.event.type === "upsert"),
    ).toBe(true);
  }
  expect(liveSubagents).toEqual(replaySubagents);
  return liveSubagents;
}
