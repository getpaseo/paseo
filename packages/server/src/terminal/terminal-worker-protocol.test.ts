import { describe, expect, it } from "vitest";
import {
  classifyTerminalWorkerProtocol,
  TERMINAL_WORKER_PROTOCOL_VERSION,
} from "./terminal-worker-protocol.js";

describe("classifyTerminalWorkerProtocol", () => {
  it("drains v7 palette workers while v8 adds workspace runtime lease metadata", () => {
    expect(TERMINAL_WORKER_PROTOCOL_VERSION).toBe(8);
    expect(classifyTerminalWorkerProtocol(7)).toBe("previous");
    expect(classifyTerminalWorkerProtocol(6)).toBe("obsolete");
  });
  it("rejects the unreleased cell protocol without a draining adapter", () => {
    expect(classifyTerminalWorkerProtocol(1, 2)).toBe("obsolete");
    expect(classifyTerminalWorkerProtocol(2, 3)).toBe("obsolete");
    expect(classifyTerminalWorkerProtocol(3, 4)).toBe("obsolete");
    expect(classifyTerminalWorkerProtocol(4, 5)).toBe("obsolete");
  });
  it.each([
    [7, "current"],
    [6, "previous"],
    [5, "obsolete"],
    [4, "obsolete"],
    [-1, "obsolete"],
    [8, "newer"],
    // A version this daemon cannot read comes from a Paseo it does not know.
    ["7", "newer"],
    [4.5, "newer"],
    [Number.NaN, "newer"],
    [undefined, "newer"],
  ])("a worker reporting %s to a daemon at 7 is %s", (reported, fit) => {
    expect(classifyTerminalWorkerProtocol(reported, 7)).toBe(fit);
  });
});

it("drains v5 terminals while v6 supplies creation timestamps", () => {
  expect(classifyTerminalWorkerProtocol(6, 6)).toBe("current");
  expect(classifyTerminalWorkerProtocol(5, 6)).toBe("previous");
});
