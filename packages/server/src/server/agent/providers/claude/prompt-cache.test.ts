import { expect, test } from "vitest";
import { ClaudePromptCacheClock } from "./prompt-cache.js";

const STARTED_AT = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE_MS = 60_000;

function written(fiveMinutes: number, oneHour: number): Record<string, unknown> {
  return {
    cache_creation_input_tokens: fiveMinutes + oneHour,
    cache_read_input_tokens: 0,
    cache_creation: {
      ephemeral_5m_input_tokens: fiveMinutes,
      ephemeral_1h_input_tokens: oneHour,
    },
  };
}

const READ_ONLY = { cache_creation_input_tokens: 0, cache_read_input_tokens: 90_000 };
const UNCACHED = { cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

test.each([
  { name: "a five minute write", usage: written(1_200, 0), lifetime: 5 * MINUTE_MS },
  { name: "a one hour write", usage: written(0, 1_200), lifetime: 60 * MINUTE_MS },
  { name: "a mostly one hour write", usage: written(200, 90_000), lifetime: 60 * MINUTE_MS },
  { name: "a mostly five minute write", usage: written(90_000, 200), lifetime: 5 * MINUTE_MS },
])("$name lapses one lifetime after the request", ({ usage, lifetime }) => {
  const clock = new ClaudePromptCacheClock();

  clock.observeRequest(usage, STARTED_AT);

  expect(clock.expiresAt()).toBe(STARTED_AT + lifetime);
});

test("a request that only reads restarts the lifetime last written", () => {
  const clock = new ClaudePromptCacheClock();
  clock.observeRequest(written(0, 1_200), STARTED_AT);

  clock.observeRequest(READ_ONLY, STARTED_AT + 10 * MINUTE_MS);

  expect(clock.expiresAt()).toBe(STARTED_AT + 70 * MINUTE_MS);
});

test("a read before any write has no known lifetime", () => {
  const clock = new ClaudePromptCacheClock();

  clock.observeRequest(READ_ONLY, STARTED_AT);

  expect(clock.expiresAt()).toBeUndefined();
});

test("a request that touches no cache reports nothing cached", () => {
  const clock = new ClaudePromptCacheClock();
  clock.observeRequest(written(1_200, 0), STARTED_AT);

  clock.observeRequest(UNCACHED, STARTED_AT + MINUTE_MS);

  expect(clock.expiresAt()).toBeUndefined();
});

test("a write that does not name its lifetime drops the earlier one", () => {
  const clock = new ClaudePromptCacheClock();
  clock.observeRequest(written(0, 1_200), STARTED_AT);

  clock.observeRequest(
    { cache_creation_input_tokens: 400, cache_read_input_tokens: 90_000 },
    STARTED_AT + MINUTE_MS,
  );
  clock.observeRequest(READ_ONLY, STARTED_AT + 2 * MINUTE_MS);

  expect(clock.expiresAt()).toBeUndefined();
});

test("forgetting drops the expiry and the lifetime behind it", () => {
  const clock = new ClaudePromptCacheClock();
  clock.observeRequest(written(1_200, 0), STARTED_AT);

  clock.forget();
  clock.observeRequest(READ_ONLY, STARTED_AT + MINUTE_MS);

  expect(clock.expiresAt()).toBeUndefined();
});
