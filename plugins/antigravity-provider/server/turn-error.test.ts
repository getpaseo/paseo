import { expect, it } from "vitest";
import { parseTurnError } from "./turn-error.js";

it.each<[string, string | null]>([
  ["⚠\nagent executor error: bad", "agent executor error: bad"],
  ["⚠\u00a0failed to construct executor: bad", "failed to construct executor: bad"],
  [
    "⚠ NOT_FOUND (code 404): Requested entity was not found.",
    "NOT_FOUND (code 404): Requested entity was not found.",
  ],
  [
    "\n⚠ NOT_FOUND (code 404): Requested entity was not found.",
    "NOT_FOUND (code 404): Requested entity was not found.",
  ],
  [
    "⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
    "NOT_FOUND (code 404): Requested entity was not found.",
  ],
  [
    "⚠\ufe0f NOT_FOUND (code 404): Requested entity was not found.\r\n",
    "NOT_FOUND (code 404): Requested entity was not found.",
  ],
  [
    "⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded for model.\n",
    "RESOURCE_EXHAUSTED (code 429): Quota exceeded for model.",
  ],
  [
    "⚠ INTERNAL (code 500): Internal error encountered.",
    "INTERNAL (code 500): Internal error encountered.",
  ],
  [
    "Checking files.\r\n⚠\ufe0f NOT_FOUND (code 404): Requested entity was not found.\r\n",
    "NOT_FOUND (code 404): Requested entity was not found.",
  ],
  ["Checking files.\n⚠ NOT_FOUND (code 404): Requested entity was not found.", null],
  ["Here is the error:\n```\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n```", null],
  [
    "I investigated:\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nRoot cause is fixed.",
    null,
  ],
  ["NOT_FOUND (code 404): here is why the endpoint returned 404.", null],
])("parses %j", (text, expected) => {
  expect(parseTurnError(text)).toBe(expected);
});
