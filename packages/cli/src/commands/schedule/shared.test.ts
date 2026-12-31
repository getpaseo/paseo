import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { selectDaemonTarget } from "../../utils/daemon-target.js";

import {
  compileEveryPresetToCron,
  parseScheduleCreateInput,
  parseScheduleUpdateInput,
} from "./shared.js";

const baseOptions = {
  daemonTarget: selectDaemonTarget({ home: process.cwd() }, {}),
  prompt: "do the thing",
  every: "5m",
  provider: "claude",
};

const baseCron = {
  daemonTarget: selectDaemonTarget({ home: process.cwd() }, {}),
  prompt: "do the thing",
  cron: "0 9 * * *",
  provider: "claude",
};

describe("parseScheduleCreateInput cwd/host validation", () => {
  test.each([baseOptions.daemonTarget, selectDaemonTarget({ host: "dev:12345" }, {})])(
    "uses the workspace directory without sending a default cwd for %j",
    (daemonTarget) => {
      expect(
        parseScheduleCreateInput({ ...baseOptions, daemonTarget, workspace: " wks_reports " })
          .target,
      ).toEqual({
        type: "new-agent",
        config: { provider: "claude", workspaceId: "wks_reports" },
      });
    },
  );

  test("rejects workspace selection for an agent target", () => {
    expect(() =>
      parseScheduleCreateInput({
        ...baseOptions,
        provider: undefined,
        target: "agent-id",
        workspace: "wks_reports",
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_TARGET" }));
  });

  test("rebinds by ID and requires a directory when clearing", () => {
    const { daemonTarget } = baseOptions;
    const base = { id: "schedule-id", daemonTarget };
    expect(parseScheduleUpdateInput({ ...base, workspace: "wks_reports" }).newAgentConfig).toEqual({
      workspaceId: "wks_reports",
    });
    expect(() => parseScheduleUpdateInput({ ...base, workspace: false })).toThrow(
      expect.objectContaining({ code: "MISSING_CWD", message: "--no-workspace requires --cwd" }),
    );
    expect(
      parseScheduleUpdateInput({ ...base, workspace: false, cwd: "/repo" }).newAgentConfig,
    ).toEqual({ workspaceId: null, cwd: "/repo" });
  });

  test("no host, no cwd → defaults to process.cwd()", () => {
    const input = parseScheduleCreateInput(baseOptions);
    expect(input.target).toEqual({
      type: "new-agent",
      config: { provider: "claude", cwd: process.cwd() },
    });
  });

  test("no host, with cwd → uses provided cwd", () => {
    const input = parseScheduleCreateInput({ ...baseOptions, cwd: "/some/other/path" });
    expect(input.target).toEqual({
      type: "new-agent",
      config: { provider: "claude", cwd: "/some/other/path" },
    });
  });

  test("host with cwd → uses provided cwd", () => {
    const input = parseScheduleCreateInput({
      ...baseOptions,
      daemonTarget: selectDaemonTarget({ host: "dev:12345" }, {}),
      cwd: "/remote/project",
    });
    expect(input.target).toEqual({
      type: "new-agent",
      config: { provider: "claude", cwd: "/remote/project" },
    });
  });

  test("host without cwd → throws MISSING_CWD", () => {
    expect(() =>
      parseScheduleCreateInput({
        ...baseOptions,
        daemonTarget: selectDaemonTarget({ host: "dev:12345" }, {}),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "MISSING_CWD",
        message: expect.stringContaining("--cwd is required when --host is specified"),
      }),
    );
  });

  test("PASEO_HOST without cwd → throws MISSING_CWD", () => {
    const daemonTarget = selectDaemonTarget({}, { PASEO_HOST: "dev:12345" });

    expect(() => parseScheduleCreateInput({ ...baseOptions, daemonTarget })).toThrow(
      expect.objectContaining({
        code: "MISSING_CWD",
        message: expect.stringContaining("--cwd is required"),
      }),
    );
  });

  test("explicit home beats PASEO_HOST and defaults cwd locally", () => {
    const daemonTarget = selectDaemonTarget({ home: process.cwd() }, { PASEO_HOST: "dev:12345" });
    expect(parseScheduleCreateInput({ ...baseOptions, daemonTarget }).target).toEqual({
      type: "new-agent",
      config: { provider: "claude", cwd: process.cwd() },
    });
  });

  test("host with whitespace-only cwd → throws MISSING_CWD", () => {
    expect(() =>
      parseScheduleCreateInput({
        ...baseOptions,
        daemonTarget: selectDaemonTarget({ host: "dev:12345" }, {}),
        cwd: "   ",
      }),
    ).toThrow(expect.objectContaining({ code: "MISSING_CWD" }));
  });
});

describe("parseScheduleCreateInput first-run timing", () => {
  test("--every compiles to cron and waits for the next slot", () => {
    const input = parseScheduleCreateInput(baseOptions);
    expect(input.cadence).toEqual({ type: "cron", expression: "*/5 * * * *" });
    expect(input.runOnCreate).toBe(false);
  });

  test("--cron with no run-now flag waits for the next cron slot", () => {
    const input = parseScheduleCreateInput(baseCron);
    expect(input.runOnCreate).toBe(false);
  });

  test("--cron with --run-now fires immediately on creation", () => {
    const input = parseScheduleCreateInput({ ...baseCron, runNow: true });
    expect(input.runOnCreate).toBe(true);
  });

  test("--cron with --timezone stores a timezone-aware cadence", () => {
    const input = parseScheduleCreateInput({
      ...baseCron,
      timezone: "  America/New_York  ",
    });

    expect(input.cadence).toEqual({
      type: "cron",
      expression: "0 9 * * *",
      timezone: "America/New_York",
    });
  });

  test("--run-now is orthogonal to a compiled preset", () => {
    const input = parseScheduleCreateInput({ ...baseOptions, runNow: true });
    expect(input.runOnCreate).toBe(true);
  });

  test("--timezone without --cron is rejected", () => {
    expect(() => parseScheduleCreateInput({ ...baseOptions, timezone: "Europe/Zurich" })).toThrow(
      expect.objectContaining({
        code: "INVALID_TIME_ZONE",
        message: "--timezone can only be used with --cron",
      }),
    );
  });
});

describe("parseScheduleCreateInput thinking", () => {
  test("sets the thinking option for each scheduled new-agent run", () => {
    const input = parseScheduleCreateInput({
      ...baseOptions,
      cwd: "/project",
      thinking: "  high  ",
    });

    expect(input.target).toEqual({
      type: "new-agent",
      config: {
        provider: "claude",
        cwd: "/project",
        thinkingOptionId: "high",
      },
    });
  });
});

describe("parseScheduleCreateInput archive on finish", () => {
  test.each([false, true])("stores %s on the new-agent target", (archiveOnFinish) => {
    const input = parseScheduleCreateInput({ ...baseOptions, cwd: "/project", archiveOnFinish });

    expect(input.target).toEqual({
      type: "new-agent",
      config: { provider: "claude", cwd: "/project", archiveOnFinish },
    });
  });

  test("rejects the flag on an agent target", () => {
    expect(() =>
      parseScheduleCreateInput({
        daemonTarget: baseOptions.daemonTarget,
        prompt: "do the thing",
        every: "5m",
        target: "00000000-0000-4000-8000-000000000001",
        archiveOnFinish: false,
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_TARGET" }));
  });
});

describe("parseScheduleUpdateInput", () => {
  const updateOptions = { id: "abc", daemonTarget: baseOptions.daemonTarget };

  test("resolves relative directories only for local updates", () => {
    const options = { ...updateOptions, cwd: " ./beta " };
    expect(parseScheduleUpdateInput(options).newAgentConfig?.cwd).toBe(resolve("beta"));
    const daemonTarget = selectDaemonTarget({ host: "dev:12345" }, {});
    expect(parseScheduleUpdateInput({ ...options, daemonTarget }).newAgentConfig?.cwd).toBe(
      "./beta",
    );
  });

  test.each([false, true])("patches archiveOnFinish to %s", (archiveOnFinish) => {
    expect(parseScheduleUpdateInput({ ...updateOptions, archiveOnFinish })).toEqual({
      id: "abc",
      newAgentConfig: { archiveOnFinish },
    });
  });

  test("rejects calls with no fields to update", () => {
    expect(() => parseScheduleUpdateInput({ ...updateOptions })).toThrow(
      expect.objectContaining({ code: "NO_UPDATES" }),
    );
  });

  test("parses prompt and name updates", () => {
    expect(
      parseScheduleUpdateInput({ ...updateOptions, prompt: "  hello  ", name: "  named  " }),
    ).toEqual({
      id: "abc",
      name: "named",
      prompt: "hello",
    });
  });

  test("name set to empty string clears the name", () => {
    expect(parseScheduleUpdateInput({ ...updateOptions, name: "" })).toEqual({
      id: "abc",
      name: null,
    });
  });

  test("rejects empty prompt", () => {
    expect(() => parseScheduleUpdateInput({ ...updateOptions, prompt: "   " })).toThrow(
      expect.objectContaining({ code: "INVALID_PROMPT" }),
    );
  });

  test("compiles --every cadence to cron", () => {
    expect(parseScheduleUpdateInput({ ...updateOptions, every: "5m" })).toEqual({
      id: "abc",
      cadence: { type: "cron", expression: "*/5 * * * *" },
    });
  });

  test("parses --cron cadence", () => {
    expect(parseScheduleUpdateInput({ ...updateOptions, cron: "30 9 * * *" })).toEqual({
      id: "abc",
      cadence: { type: "cron", expression: "30 9 * * *" },
    });
  });

  test("parses --cron cadence with --timezone", () => {
    expect(
      parseScheduleUpdateInput({ ...updateOptions, cron: "30 9 * * *", timezone: "Europe/Zurich" }),
    ).toEqual({
      id: "abc",
      cadence: { type: "cron", expression: "30 9 * * *", timezone: "Europe/Zurich" },
    });
  });

  test("rejects passing both --every and --cron", () => {
    expect(() =>
      parseScheduleUpdateInput({ ...updateOptions, every: "5m", cron: "0 9 * * *" }),
    ).toThrow(expect.objectContaining({ code: "INVALID_CADENCE" }));
  });

  test("rejects --timezone without --cron", () => {
    expect(() => parseScheduleUpdateInput({ ...updateOptions, timezone: "Europe/Zurich" })).toThrow(
      expect.objectContaining({ code: "INVALID_TIME_ZONE" }),
    );
  });

  test("parses provider/model shorthand and explicit mode", () => {
    expect(
      parseScheduleUpdateInput({
        ...updateOptions,
        provider: "codex/gpt-5",
        mode: "full-access",
        cwd: "/tmp/proj",
      }),
    ).toEqual({
      id: "abc",
      newAgentConfig: {
        provider: "codex",
        model: "gpt-5",
        modeId: "full-access",
        cwd: "/tmp/proj",
      },
    });
  });

  test("--mode with empty value clears the modeId", () => {
    expect(parseScheduleUpdateInput({ ...updateOptions, mode: "" })).toEqual({
      id: "abc",
      newAgentConfig: { modeId: null },
    });
  });

  test("rejects empty --cwd", () => {
    expect(() => parseScheduleUpdateInput({ ...updateOptions, cwd: "   " })).toThrow(
      expect.objectContaining({ code: "INVALID_CWD" }),
    );
  });

  test("--max-runs sets a positive integer; --no-max-runs clears", () => {
    expect(parseScheduleUpdateInput({ ...updateOptions, maxRuns: "3" })).toEqual({
      id: "abc",
      maxRuns: 3,
    });
    expect(parseScheduleUpdateInput({ ...updateOptions, clearMaxRuns: true })).toEqual({
      id: "abc",
      maxRuns: null,
    });
  });

  test("rejects passing both --max-runs and --no-max-runs", () => {
    expect(() =>
      parseScheduleUpdateInput({ ...updateOptions, maxRuns: "3", clearMaxRuns: true }),
    ).toThrow(expect.objectContaining({ code: "CONFLICTING_MAX_RUNS" }));
  });

  test("--expires-in computes an absolute timestamp; --no-expires-in clears", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      expect(parseScheduleUpdateInput({ ...updateOptions, expiresIn: "1h" })).toEqual({
        id: "abc",
        expiresAt: "2026-01-01T01:00:00.000Z",
      });
    } finally {
      vi.useRealTimers();
    }

    expect(parseScheduleUpdateInput({ ...updateOptions, clearExpires: true })).toEqual({
      id: "abc",
      expiresAt: null,
    });
  });

  test("rejects passing both --expires-in and --no-expires-in", () => {
    expect(() =>
      parseScheduleUpdateInput({ ...updateOptions, expiresIn: "1h", clearExpires: true }),
    ).toThrow(expect.objectContaining({ code: "CONFLICTING_EXPIRES" }));
  });
});

describe("compileEveryPresetToCron", () => {
  test.each([
    ["1m", "*/1 * * * *"],
    ["15m", "*/15 * * * *"],
    ["1h", "0 * * * *"],
    ["6h", "0 */6 * * *"],
    ["1d", "0 0 * * *"],
  ])("compiles %s", (value, expected) => {
    expect(compileEveryPresetToCron(value)).toBe(expected);
  });

  test.each(["30s", "7m", "5h", "2d"])("rejects rolling interval %s", (value) => {
    expect(() => compileEveryPresetToCron(value)).toThrow(
      expect.objectContaining({ code: "UNREPRESENTABLE_CADENCE" }),
    );
  });

  test.each(["15minutes", "junk15m", "1h-nope"])("rejects malformed preset %s", (value) => {
    expect(() => compileEveryPresetToCron(value)).toThrow("Invalid duration format");
  });
});
