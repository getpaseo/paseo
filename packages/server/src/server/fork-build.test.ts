import { describe, expect, it } from "vitest";
import { DAEMON_FORK_BUILD, formatDaemonVersionWithForkBuild } from "./fork-build.js";

describe("daemon fork-build", () => {
  it("appends the djbclark fork marker to daemon version strings", () => {
    expect(DAEMON_FORK_BUILD).toBe("djbclark fork 13");
    expect(formatDaemonVersionWithForkBuild("0.21.1")).toBe("0.21.1 · djbclark fork 13");
    expect(formatDaemonVersionWithForkBuild("0.21.1 · djbclark fork 13")).toBe(
      "0.21.1 · djbclark fork 13",
    );
    expect(formatDaemonVersionWithForkBuild(undefined)).toBe("unknown");
  });
});
