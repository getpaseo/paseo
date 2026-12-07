import { expect, test } from "vitest";
import { buildGptVoiceContext } from "./gpt-voice-context.js";

test("seeds voice with recent messages and omits private intermediate rows", () => {
  const context = buildGptVoiceContext([
    { type: "user_message", text: "Check the build." },
    { type: "reasoning", text: "Provider reasoning" },
    { type: "assistant_message", text: "The build passed." },
  ]);
  expect(context).toEqual([
    { role: "user", text: "Check the build." },
    { role: "assistant", text: "The build passed." },
  ]);
});

test("bounds the history and prefers the newest messages", () => {
  const context = buildGptVoiceContext([
    { type: "user_message", text: "The oldest request." },
    ...Array.from({ length: 5 }, () => ({
      type: "assistant_message" as const,
      text: "a".repeat(2000),
    })),
    { type: "user_message", text: "The latest request." },
  ]);
  expect(context.map((item) => item.text).join("").length).toBeLessThanOrEqual(6000);
  expect(context.some((item) => item.text === "The oldest request.")).toBe(false);
  expect(context.at(-1)?.text).toBe("The latest request.");
});
