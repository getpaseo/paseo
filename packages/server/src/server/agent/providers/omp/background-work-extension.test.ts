import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from "vitest";

import {
  createOmpBackgroundWorkExtensionFile,
  OMP_BACKGROUND_WORK_STATUS_KEY,
  parseOmpBackgroundWorkStatus,
  type OmpBackgroundWorkExtensionFile,
} from "./background-work-extension.js";

interface FakeJob {
  id: string;
  type: string;
  label: string;
  intent?: string;
  command?: string;
}

interface FakeContext {
  getAsyncJobSnapshot?: () => { running: FakeJob[] };
  ui: { setStatus: (key: string, text: string | undefined) => void };
}

type FakeHandler = (event: { type: string }, ctx: FakeContext) => void;

interface FakeHost {
  handlers: Map<string, FakeHandler>;
  pi: { on(event: string, handler: FakeHandler): void };
}

interface ExtensionModule {
  default: (pi: FakeHost["pi"]) => void;
}

const EMPTY_STATUS = '{"v":1,"jobs":[]}';
const sleepJob: FakeJob = { id: "bg_1", type: "bash", label: "sleep 45", command: "sleep 45" };
const sleepJobStatus = JSON.stringify({
  v: 1,
  jobs: [{ id: "bg_1", type: "bash", label: "sleep 45", command: "sleep 45" }],
});

let extensionFile: OmpBackgroundWorkExtensionFile | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await extensionFile?.cleanup();
  extensionFile = undefined;
});

async function installExtension(): Promise<FakeHost> {
  extensionFile = await createOmpBackgroundWorkExtensionFile();
  // The extension path is a runtime temp file, so it can only be loaded dynamically.
  const module = (await import(pathToFileURL(extensionFile.path).href)) as ExtensionModule;
  const handlers = new Map<string, FakeHandler>();
  const host: FakeHost = {
    handlers,
    pi: {
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    },
  };
  module.default(host.pi);
  return host;
}

function fire(host: FakeHost, event: string, ctx: FakeContext): void {
  const handler = host.handlers.get(event);
  if (!handler) throw new Error(`No handler registered for ${event}`);
  handler({ type: event }, ctx);
}

function createSession() {
  const session = { running: [] as FakeJob[], snapshotFails: false };
  const setStatus = vi.fn();
  const ctx: FakeContext = {
    getAsyncJobSnapshot: () => {
      if (session.snapshotFails) throw new Error("snapshot unavailable");
      return { running: session.running };
    },
    ui: { setStatus },
  };
  return { ctx, setStatus, session };
}

function publishedTexts(setStatus: Mock): string[] {
  return setStatus.mock.calls.map((call) => call[1] as string);
}

describe("OMP background work extension file", () => {
  test("writes a module that exports the extension function", async () => {
    const file = await createOmpBackgroundWorkExtensionFile();
    try {
      // The generated module lives at a runtime temp path, so it can only be loaded dynamically.
      const module = (await import(pathToFileURL(file.path).href)) as ExtensionModule;
      expect(typeof module.default).toBe("function");
    } finally {
      await file.cleanup();
    }
  });

  // Windows does not keep separate owner/group/other permission bits.
  test.skipIf(process.platform === "win32")(
    "writes the module readable by its owner only",
    async () => {
      const file = await createOmpBackgroundWorkExtensionFile();
      try {
        expect(statSync(file.path).mode & 0o777).toBe(0o600);
      } finally {
        await file.cleanup();
      }
    },
  );

  test("cleanup removes the private directory", async () => {
    const file = await createOmpBackgroundWorkExtensionFile();
    await file.cleanup();
    expect(existsSync(file.path)).toBe(false);
  });
});

describe("OMP background work extension polling", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  test("publishes the empty job list as soon as a session starts", async () => {
    const host = await installExtension();
    const { ctx, setStatus } = createSession();

    fire(host, "session_start", ctx);

    expect(setStatus.mock.calls).toEqual([[OMP_BACKGROUND_WORK_STATUS_KEY, EMPTY_STATUS]]);
  });

  test("publishes again only when the running job list changes", async () => {
    const host = await installExtension();
    const { ctx, setStatus, session } = createSession();
    fire(host, "session_start", ctx);

    vi.advanceTimersByTime(250);
    session.running = [sleepJob];
    vi.advanceTimersByTime(250);
    vi.advanceTimersByTime(750);

    expect(publishedTexts(setStatus)).toEqual([EMPTY_STATUS, sleepJobStatus]);
  });

  test("stops polling when the session shuts down", async () => {
    const host = await installExtension();
    const { ctx, setStatus, session } = createSession();
    fire(host, "session_start", ctx);

    fire(host, "session_shutdown", ctx);
    session.running = [sleepJob];
    vi.advanceTimersByTime(1000);

    expect(publishedTexts(setStatus)).toEqual([EMPTY_STATUS]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("session switch replaces the previous poll with one poll on the new context", async () => {
    const host = await installExtension();
    const first = createSession();
    const second = createSession();
    fire(host, "session_start", first.ctx);

    fire(host, "session_switch", second.ctx);
    second.session.running = [sleepJob];
    vi.advanceTimersByTime(250);

    expect(first.setStatus.mock.calls).toEqual([[OMP_BACKGROUND_WORK_STATUS_KEY, EMPTY_STATUS]]);
    expect(publishedTexts(second.setStatus)).toEqual([EMPTY_STATUS, sleepJobStatus]);
    expect(vi.getTimerCount()).toBe(1);
  });

  test("keeps polling after a snapshot throws", async () => {
    const host = await installExtension();
    const { ctx, setStatus, session } = createSession();
    fire(host, "session_start", ctx);

    session.snapshotFails = true;
    expect(() => vi.advanceTimersByTime(250)).not.toThrow();

    session.snapshotFails = false;
    session.running = [sleepJob];
    vi.advanceTimersByTime(250);

    expect(publishedTexts(setStatus)).toEqual([EMPTY_STATUS, sleepJobStatus]);
  });

  test("does nothing when the session has no job snapshot reader", async () => {
    const host = await installExtension();
    const setStatus = vi.fn();

    fire(host, "session_start", { ui: { setStatus } });
    vi.advanceTimersByTime(1000);

    expect(setStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("published status parses into background work for the client", async () => {
    const host = await installExtension();
    const { ctx, setStatus, session } = createSession();
    fire(host, "session_start", ctx);
    session.running = [sleepJob];
    vi.advanceTimersByTime(250);

    const [latestText] = publishedTexts(setStatus).slice(-1);

    expect(parseOmpBackgroundWorkStatus(latestText, { canStop: true })).toEqual([
      {
        id: "bg_1",
        kind: "shell",
        description: "sleep 45",
        command: "sleep 45",
        canStop: true,
      },
    ]);
  });
});

describe("parseOmpBackgroundWorkStatus", () => {
  test("maps bash jobs to shell work and falls back to the label for the command", () => {
    const text = JSON.stringify({
      v: 1,
      jobs: [
        { id: "bg_1", type: "bash", label: "sleep 45", command: "sleep 45" },
        { id: "bg_2", type: "bash", label: "tail -f log" },
      ],
    });

    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toEqual([
      { id: "bg_1", kind: "shell", description: "sleep 45", command: "sleep 45", canStop: true },
      {
        id: "bg_2",
        kind: "shell",
        description: "tail -f log",
        command: "tail -f log",
        canStop: true,
      },
    ]);
  });

  test("passes other job types through with their own kind", () => {
    const text = JSON.stringify({
      v: 1,
      jobs: [{ id: "bg_3", type: "eval", label: "print(1)" }],
    });

    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toEqual([
      { id: "bg_3", kind: "eval", description: "print(1)", canStop: true },
    ]);
  });

  test("prefers the job intent over its label for the description", () => {
    const text = JSON.stringify({
      v: 1,
      jobs: [{ id: "bg_1", type: "bash", label: "sleep 45", intent: "Wait for fixtures" }],
    });

    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toEqual([
      {
        id: "bg_1",
        kind: "shell",
        description: "Wait for fixtures",
        command: "sleep 45",
        canStop: true,
      },
    ]);
  });

  test("drops subagent task jobs because they already appear as subagent cards", () => {
    const text = JSON.stringify({
      v: 1,
      jobs: [{ id: "bg_4", type: "task", label: "review" }],
    });

    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toEqual([]);
  });

  test("drops job ids that are unsafe to interpolate into a slash command", () => {
    const text = JSON.stringify({
      v: 1,
      jobs: [
        { id: "bg_1; rm -rf ~", type: "bash", label: "sleep 45" },
        { id: "bg_2", type: "bash", label: "sleep 45" },
      ],
    });

    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toEqual([
      { id: "bg_2", kind: "shell", description: "sleep 45", command: "sleep 45", canStop: true },
    ]);
  });

  test.each([
    ["undefined", undefined],
    ["a non-string value", 42],
    ["text that is not JSON", "not json"],
    ["an unsupported version", '{"v":2,"jobs":[]}'],
    ["a missing jobs list", '{"v":1}'],
    ["a job without a label", '{"v":1,"jobs":[{"id":"bg_1","type":"bash"}]}'],
  ])("returns null for %s", (_description, text) => {
    expect(parseOmpBackgroundWorkStatus(text, { canStop: true })).toBeNull();
  });
});
