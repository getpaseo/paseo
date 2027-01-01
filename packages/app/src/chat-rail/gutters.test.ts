import { describe, expect, it } from "vitest";
import { CHAT_OUTLINE_GUTTER_INSET } from "@/agent-stream/chat-outline/geometry";
import { resolveChatColumnGutters } from "./gutters";

function laneAt(paneWidth: number, contentMaxWidth: number | undefined = 820) {
  return resolveChatColumnGutters({
    outlineInset: CHAT_OUTLINE_GUTTER_INSET,
    contentMaxWidth,
    paneWidth,
  });
}

describe("resolveChatColumnGutters", () => {
  it("uses symmetric base gutters when no outline lane is reserved", () => {
    expect(
      resolveChatColumnGutters({ outlineInset: 0, contentMaxWidth: 820, paneWidth: 1400 }),
    ).toEqual({ paddingLeft: 16, paddingRight: 16 });
  });

  it("mirrors the lane on the right so a capped column stays centred", () => {
    expect(laneAt(1400)).toEqual({ paddingLeft: 60, paddingRight: 60 });
    expect(laneAt(2560)).toEqual({ paddingLeft: 60, paddingRight: 60 });
    expect(laneAt(1400, 1200)).toEqual({ paddingLeft: 60, paddingRight: 60 });
  });

  it("gives the right gutter only the width the capped column leaves over", () => {
    expect(laneAt(918)).toEqual({ paddingLeft: 60, paddingRight: 38 });
    expect(laneAt(918, 1200)).toEqual({ paddingLeft: 60, paddingRight: 16 });
  });

  it("reserves only the lane when content width is Full", () => {
    expect(
      resolveChatColumnGutters({
        outlineInset: CHAT_OUTLINE_GUTTER_INSET,
        contentMaxWidth: undefined,
        paneWidth: 1400,
      }),
    ).toEqual({ paddingLeft: 60, paddingRight: 16 });
  });
});
