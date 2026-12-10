import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { findLastUserMessageRowId, isAtFollowableEnd } from "./prompt-anchor";

const timestamp = new Date("2026-12-10T00:00:00.000Z");

function user(id: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp };
}

function assistant(id: string): StreamItem {
  return { kind: "assistant_message", id, text: id, timestamp };
}

describe("findLastUserMessageRowId", () => {
  it("returns the newest user message across groups in list order", () => {
    expect(
      findLastUserMessageRowId([
        [user("old"), assistant("a1")],
        [user("middle")],
        [user("newest"), assistant("a2")],
      ]),
    ).toBe("newest");
  });

  it("looks into older groups when the newest group has no user message", () => {
    expect(findLastUserMessageRowId([[user("old")], [assistant("a1")], []])).toBe("old");
  });

  it("returns null without a user message", () => {
    expect(findLastUserMessageRowId([[assistant("a1")], []])).toBeNull();
  });
});

describe("isAtFollowableEnd", () => {
  it("is at the end of the content", () => {
    expect(isAtFollowableEnd({ distanceFromEnd: 0, anchoredEndSpace: 0, threshold: 1 })).toBe(true);
  });

  it("is not at the end while space is kept below an anchored prompt", () => {
    expect(isAtFollowableEnd({ distanceFromEnd: 0, anchoredEndSpace: 240, threshold: 1 })).toBe(
      false,
    );
  });

  it("is not at the end short of it", () => {
    expect(isAtFollowableEnd({ distanceFromEnd: 40, anchoredEndSpace: 0, threshold: 1 })).toBe(
      false,
    );
  });
});
