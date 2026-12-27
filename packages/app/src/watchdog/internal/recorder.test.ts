import {
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
} from "@/mobile-panels/workspace-switch";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { afterEach, expect, test, vi } from "vitest";
import { createRecorder } from "./recorder";

function fixture({ reactProfiling = true, nativeCallMs = [] as number[] } = {}) {
  const events: { name: string; fields: Record<string, string> }[] = [];
  const sessions: Record<string, string>[] = [];
  let heartbeats = 0;
  let now = 0;
  const delays = [...nativeCallMs];
  const recorder = createRecorder(
    {
      startRecorder: (metadata) => {
        sessions.push(metadata);
        return 250;
      },
      record: (name, fields) => events.push({ name, fields }),
      heartbeat: () => {
        heartbeats++;
      },
      // The native clock runs 100 ms ahead of the JS clock and each read can stall the caller.
      elapsedMs: () => {
        now += delays.shift() ?? 0;
        return 100 + now;
      },
    },
    { version: "1.2.3", revision: "abc123", builtAt: "2026-01-01", reactProfiling },
    () => now,
  );
  return {
    recorder,
    events,
    sessions,
    heartbeats: () => heartbeats,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** The pressed event's clock pairing for a native clock that costs nothing to read. */
function pairedAt(jsMs: number) {
  return { clockMonoMs: String(100 + jsMs), clockJsMonoMs: String(jsMs), clockErrorMs: "0" };
}

afterEach(() => {
  vi.useRealTimers();
});

test.each([true, false])("the session records whether React profiling is %s", (reactProfiling) => {
  vi.useFakeTimers();
  const { recorder, sessions } = fixture({ reactProfiling });
  recorder.start();
  recorder.start();
  expect(sessions).toEqual([
    {
      version: "1.2.3",
      build: "abc123",
      builtAt: "2026-01-01",
      reactProfiling: String(reactProfiling),
    },
  ]);
});

test("a started recorder beats at the native interval and summarizes renders every second", () => {
  vi.useFakeTimers();
  const { recorder, events, heartbeats } = fixture();
  recorder.start();
  recorder.start();
  recorder.render({ id: "Stream", phase: "mount", actualDuration: 1, startTime: 0, commitTime: 1 });
  vi.advanceTimersByTime(999);
  expect(heartbeats()).toBe(3);
  expect(events).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(heartbeats()).toBe(4);
  expect(events.map((event) => event.name)).toEqual(["react.render.summary"]);
});

test("interleaved hosts keep independent parent spans and durations", () => {
  const { recorder, events, advance } = fixture();
  const a = recorder.trace({ host: "a" });
  const b = recorder.trace({ host: "b" });
  a.beginSection("frame");
  advance(5);
  b.beginSection("frame");
  a.beginSection("parse");
  advance(15);
  a.endSection();
  b.endSection();
  a.endSection();
  expect(
    events.map(({ name, fields }) => [
      name,
      fields.host,
      fields.span,
      fields.parent,
      fields.durationMs,
    ]),
  ).toEqual([
    ["frame.begin", "a", "1:1", "", undefined],
    ["frame.begin", "b", "2:1", "", undefined],
    ["parse.begin", "a", "1:2", "1:1", undefined],
    ["parse.end", "a", "1:2", undefined, "15"],
    ["frame.end", "b", "2:1", undefined, "15"],
    ["frame.end", "a", "1:1", undefined, "20"],
  ]);
});

test("slow renders preserve commit identity while fast renders are summarized", () => {
  vi.useFakeTimers();
  const { recorder, events } = fixture();
  recorder.start();
  for (const actualDuration of [1, 2, 30])
    recorder.render({
      id: "Stream",
      phase: "update",
      actualDuration,
      startTime: 4,
      commitTime: 40,
    });
  vi.advanceTimersByTime(2000);
  expect(events).toEqual([
    {
      name: "react.render.slow",
      fields: {
        region: "Stream",
        phase: "update",
        renderMs: "30",
        startMs: "4",
        commitMs: "40",
        jsMonoMs: "0",
      },
    },
    {
      name: "react.render.summary",
      fields: { region: "Stream", count: "3", totalMs: "33", maxMs: "30", jsMonoMs: "0" },
    },
  ]);
});

test("dynamic regions are bounded and summaries reset each interval", () => {
  vi.useFakeTimers();
  const { recorder, events } = fixture();
  recorder.start();
  for (let i = 0; i < 10000; i++)
    recorder.render({
      id: String(i),
      phase: "mount",
      actualDuration: 1,
      startTime: 0,
      commitTime: 1,
    });
  vi.advanceTimersByTime(1000);
  expect(events.length).toBe(129);
  expect(events.at(-1)?.fields).toEqual({
    region: "other",
    count: "9872",
    totalMs: "9872",
    maxMs: "1",
    jsMonoMs: "0",
  });
  recorder.render({ id: "new", phase: "mount", actualDuration: 1, startTime: 0, commitTime: 1 });
  vi.advanceTimersByTime(1000);
  expect(events.at(-1)?.fields.region).toBe("new");
});

test("sidebar switch records the destination commit, readiness and root renders through release", async () => {
  const { recorder, events, advance } = fixture();
  const afterPaint = createManualAfterPaintScheduler();
  const controller = createWorkspaceSwitch({
    diagnostics: recorder.workspaceSwitch,
    present: () => advance(2),
    prepare: () => () => {},
    navigate: () => {},
    afterPaint,
  });
  const command = createWorkspaceSwitchCommand({
    pressClock: recorder.now,
    isCompactNative: () => true,
    getController: () => controller,
    getFocusedWorkspace: () => ({ serverId: "local", workspaceId: "a" }),
    getSettledPanel: () => ({ target: "agent-list", revision: 1 }),
    dismissKeyboard: () => advance(1),
    closeWorkspaceSidebar: () => {},
    workspaceExists: () => true,
    navigateToWorkspace: () => {},
  });
  const render = (actualDuration: number, id = "App") =>
    recorder.render({ id, phase: "update", actualDuration, startTime: 0, commitTime: 20 });
  render(1);
  command.openWorkspace({ serverId: "local", workspaceId: "b" });
  const destination = controller.getOpeningDestination("local", "b")!;
  expect(events.map((e) => e.name)).toEqual([
    "workspace.switch.press",
    "workspace.switch.cover_on",
  ]);
  advance(17);
  destination.measure?.("committed");
  destination.measure?.({ rows: 7 });
  render(5, "WorkspaceDeck");
  render(16);
  advance(10);
  await Promise.resolve();
  destination.measure?.({ rows: 11 });
  render(3.5);
  advance(80);
  destination.laidOut();
  advance(20);
  destination.measure?.("listReady");
  destination.present({ kind: "fallthrough", view: "chat" });
  await new Promise<void>((resolve) => {
    scheduleTask(ImmediatePriority, () => resolve());
  });
  render(4);
  advance(18);
  afterPaint.run();
  render(1);
  expect(events.filter((e) => e.name.startsWith("workspace.switch."))).toEqual([
    {
      name: "workspace.switch.press",
      // The press keeps its input time; the clocks are paired after the keyboard is dismissed.
      fields: { switchId: "1", jsMonoMs: "0", ...pairedAt(1) },
    },
    { name: "workspace.switch.cover_on", fields: { switchId: "1", jsMonoMs: "3" } },
    {
      name: "workspace.switch.first_commit_rows",
      fields: { switchId: "1", jsMonoMs: "20", count: "7" },
    },
    { name: "workspace.switch.first_task_end", fields: { switchId: "1", jsMonoMs: "30" } },
    { name: "workspace.switch.probe_laid_out", fields: { switchId: "1", jsMonoMs: "110" } },
    { name: "workspace.switch.list_ready", fields: { switchId: "1", jsMonoMs: "130" } },
    { name: "workspace.switch.cover_off", fields: { switchId: "1", jsMonoMs: "130" } },
    {
      name: "workspace.switch.finished",
      fields: { switchId: "1", jsMonoMs: "150", smallCommitCount: "2", smallCommitTotalMs: "7.5" },
    },
  ]);
});

test("a failed preparation closes the switch window before activity starts", () => {
  const { recorder, events } = fixture();
  const controller = createWorkspaceSwitch({
    diagnostics: recorder.workspaceSwitch,
    present: () => {},
    prepare: () => {
      throw new Error("prepare failed");
    },
    navigate: () => {},
    afterPaint: createManualAfterPaintScheduler(),
  });
  expect(() => controller.begin({ serverId: "local", workspaceId: "b" }, () => {})).toThrow(
    "prepare failed",
  );
  expect(events.at(-1)?.name).toBe("workspace.switch.finished");
});

test("a replacement ignores the prior destination's microtask, rows, readiness and render time", async () => {
  const { recorder, events } = fixture();
  const trace = recorder.workspaceSwitch;
  trace.begin(1);
  trace.committed(1);
  recorder.render({ id: "App", phase: "update", actualDuration: 8, startTime: 0, commitTime: 8 });
  trace.begin(2);
  const afterReplacement = events.length;
  trace.rows(1, 7);
  trace.listReady(1);
  await Promise.resolve();
  trace.finish();
  expect(events.slice(afterReplacement)).toEqual([
    {
      name: "workspace.switch.finished",
      fields: { switchId: "2", jsMonoMs: "0", smallCommitCount: "0", smallCommitTotalMs: "0" },
    },
  ]);
});

test("the loading commit closes the row sample before cached history mounts", async () => {
  const { recorder, events } = fixture();
  const trace = recorder.workspaceSwitch;
  trace.begin(1);
  trace.committed(1);
  recorder.render({ id: "App", phase: "update", actualDuration: 32, startTime: 0, commitTime: 32 });
  await Promise.resolve();
  trace.rows(1, 7);
  expect(events.filter((event) => event.name === "workspace.switch.first_commit_rows")).toEqual([
    {
      name: "workspace.switch.first_commit_rows",
      fields: { switchId: "1", jsMonoMs: "0", count: "0" },
    },
  ]);
});

test("without React profiling a finished switch reports no commit totals", () => {
  const { recorder, events } = fixture({ reactProfiling: false });
  recorder.workspaceSwitch.begin(1);
  recorder.workspaceSwitch.finish();
  expect(events.at(-1)).toEqual({
    name: "workspace.switch.finished",
    fields: { switchId: "1", jsMonoMs: "0" },
  });
});

test("switch press keeps the input time and pairs clocks on the shortest native read", () => {
  const { recorder, events, advance } = fixture({ nativeCallMs: [4, 0.5, 2] });
  advance(10);
  recorder.workspaceSwitch.begin(1, 5);
  expect(events).toEqual([
    {
      name: "workspace.switch.press",
      fields: {
        switchId: "1",
        jsMonoMs: "5",
        clockMonoMs: "114.5",
        clockJsMonoMs: "14.25",
        clockErrorMs: "0.25",
      },
    },
  ]);
});

test("touch-down warm records warm read timing, native finger-up, hold time, and held-copy hit", () => {
  const { recorder, events, advance } = fixture();
  const afterPaint = createManualAfterPaintScheduler();
  const controller = createWorkspaceSwitch({
    diagnostics: recorder.workspaceSwitch,
    present: () => {},
    prepare: () => {
      recorder.workspaceSwitch.timelineRead({ source: "held", durationMs: 0.2 });
      return () => {};
    },
    navigate: () => {},
    afterPaint,
  });
  const command = createWorkspaceSwitchCommand({
    pressClock: recorder.now,
    diagnostics: recorder.workspaceSwitch,
    isCompactNative: () => true,
    getController: () => controller,
    getFocusedWorkspace: () => ({ serverId: "local", workspaceId: "a" }),
    getSettledPanel: () => ({ target: "agent-list", revision: 1 }),
    dismissKeyboard: () => {},
    closeWorkspaceSidebar: () => {},
    workspaceExists: () => true,
    warmWorkspace: () => {
      advance(35);
      return "warmed";
    },
    navigateToWorkspace: () => {},
  });

  // Finger lands natively at t=100, JS receives onTouchStart at t=104, warm takes 35 ms (104..139).
  advance(104);
  command.warmWorkspace?.({ serverId: "local", workspaceId: "b" }, { nativeTimestampMs: 100 });

  // Finger lifts natively at t=170, JS handles onPress at t=176 (6 ms queue delay, 70 ms hold).
  advance(37);
  command.openWorkspace({ serverId: "local", workspaceId: "b" }, { nativeTimestampMs: 170 });

  expect(
    events.filter(
      (e) => e.name === "workspace.touch_down" || e.name.startsWith("workspace.switch."),
    ),
  ).toEqual([
    {
      name: "workspace.touch_down",
      fields: {
        jsMonoMs: "104",
        outcome: "warmed",
        warmStartMs: "104",
        warmEndMs: "139",
        warmDurationMs: "35",
        nativeTouchDownMs: "100",
        touchDownQueueDelayMs: "4",
      },
    },
    {
      name: "workspace.switch.press",
      fields: {
        switchId: "1",
        jsMonoMs: "176",
        ...pairedAt(176),
        fingerUpJsMs: "170",
        pressQueueDelayMs: "6",
        touchDownJsMs: "104",
        nativeTouchDownJsMs: "100",
        holdMs: "70",
        warmOutcome: "warmed",
        warmStartMs: "104",
        warmEndMs: "139",
        warmDurationMs: "35",
      },
    },
    { name: "workspace.switch.cover_on", fields: { switchId: "1", jsMonoMs: "176" } },
    {
      name: "workspace.switch.timeline_read",
      fields: {
        switchId: "1",
        jsMonoMs: "176",
        source: "held",
        hitHeld: "true",
        durationMs: "0.2",
      },
    },
  ]);
});

test("foreign-epoch native timestamps are ignored instead of corrupting hold or queue delay", () => {
  const { recorder, events, advance } = fixture();
  advance(50);
  recorder.workspaceSwitch.begin(1, 50, {
    serverId: "local",
    workspaceId: "b",
    fingerUpNativeMs: 1_700_000_000_000,
  });
  expect(events).toEqual([
    {
      name: "workspace.switch.press",
      fields: {
        switchId: "1",
        jsMonoMs: "50",
        ...pairedAt(50),
      },
    },
  ]);
});
