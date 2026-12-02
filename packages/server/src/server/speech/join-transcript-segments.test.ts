import { describe, expect, it } from "vitest";

import { joinTranscriptSegments } from "./join-transcript-segments.js";

describe("joinTranscriptSegments", () => {
  it.each([
    [["hello", "world"], "hello world"],
    [["今日は", "晴れです"], "今日は晴れです"],
    [["今日は。", "明日は"], "今日は。明日は"],
    [["カタカナ", "ひらがな"], "カタカナひらがな"],
    [["我今天", "很开心"], "我今天很开心"],
    [["안녕", "하세요"], "안녕 하세요"],
    [["Hello", "世界"], "Hello世界"],
    [["世界", "hello"], "世界hello"],
    [["안녕", "世界"], "안녕 世界"],
    [["hello", "", "  ", "world"], "hello world"],
    [["  hello ", " world  "], "hello world"],
    [[], ""],
  ])("joins %j into %j", (segments, expected) => {
    expect(joinTranscriptSegments(segments)).toBe(expected);
  });
});
