import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { logTransition, type OutputMuteBackend, type OutputMuteLog } from "./backend.js";

const COMMAND_TIMEOUT_MS = 2_000;
const RECHECK_INTERVAL_MS = 1_000;
// WirePlumber leaves the headset profile a few seconds after the microphone closes.
const MAX_RESTORE_RECHECKS = 10;
const UNMUTE_ATTEMPTS = 3;
const UNMUTE_RETRY_DELAY_MS = 200;

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

/** Runs `task` once, later. Returns a cancel function. */
export type RecheckScheduler = (task: () => Promise<void>) => () => void;

interface Sink {
  /** How to address the sink now. PipeWire renumbers sinks and reuses the numbers. */
  id: string;
  /** Which remembered mute this is: WirePlumber stores one per Bluetooth profile. */
  key: string;
  muted: boolean;
}

interface SinkTool {
  readDefault(): Promise<Sink | null>;
  read(id: string): Promise<Sink | null>;
  /** Looks through every sink that is present, default or not. */
  find(key: string): Promise<Sink | null>;
  setMuted(id: string, muted: boolean): Promise<CommandResult>;
}

interface Ownership {
  tool: SinkTool;
  id: string;
  /** A new node can read as unmuted until WirePlumber has restored its mute. */
  readUnmutedOnce: boolean;
}

/**
 * Mutes through `wpctl`, or `pactl` without WirePlumber. Neither reports changes in a form worth
 * parsing, so while something is muted or left to unmute the sinks are read again every second.
 */
export function createLinuxOutputMuteBackend({
  log,
  runCommand = runOsCommand,
  scheduleRecheck = scheduleRecheckWithTimer,
  pauseBeforeRetry = () => sleep(UNMUTE_RETRY_DELAY_MS),
}: {
  log: OutputMuteLog;
  runCommand?: CommandRunner;
  scheduleRecheck?: RecheckScheduler;
  pauseBeforeRetry?: () => Promise<void>;
}): OutputMuteBackend {
  const run = (command: string, ...args: string[]) =>
    runCommand(command, args, {
      timeoutMs: COMMAND_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    });
  const tools = [createWpctl(run), createPactl(run)];

  const owned = new Map<string, Ownership>();
  // Sinks already dealt with under the current request. Each is muted at most once, so a user who
  // unmutes stays unmuted.
  const handled = new Set<string>();
  let desiredMuted = false;
  let restoreRechecksLeft = 0;
  let cancelRecheck: (() => void) | null = null;
  let queue: Promise<void> = Promise.resolve();

  function report(action: string, sink: { id: string; key: string; muted: boolean | null }): void {
    logTransition(log, {
      action,
      desiredMuted,
      deviceId: sink.id,
      profileKey: sink.key,
      observedMuted: sink.muted,
      ownedProfiles: [...owned.keys()],
    });
  }

  async function readDefault(): Promise<{ tool: SinkTool; sink: Sink } | null> {
    for (const tool of tools) {
      const sink = await tool.readDefault();
      if (sink) return { tool, sink };
    }
    return null;
  }

  /** Whether a sink this backend muted has been unmuted by someone else. */
  function wasUnmutedExternally(sink: Sink, ownership: Ownership): boolean {
    const confirmed = !sink.muted && ownership.readUnmutedOnce;
    ownership.readUnmutedOnce = !sink.muted;
    return confirmed;
  }

  async function muteDefault(): Promise<void> {
    const current = await readDefault();
    if (!current) return;
    const { tool, sink } = current;
    const ownership = owned.get(sink.key);

    if (handled.has(sink.key)) {
      if (ownership && wasUnmutedExternally(sink, ownership)) {
        owned.delete(sink.key);
        report("respect-external-unmute", sink);
      }
      return;
    }

    handled.add(sink.key);
    if (sink.muted) {
      report(ownership ? "keep-muted" : "respect-existing-mute", sink);
      return;
    }
    owned.set(sink.key, { tool, id: sink.id, readUnmutedOnce: false });
    const result = await tool.setMuted(sink.id, true);
    if (!result.ok && !(await tool.read(sink.id))?.muted) {
      owned.delete(sink.key);
      log.warn("[output-mute] could not mute the output", result.stderr);
      report("mute-failed", sink);
      return;
    }
    report("mute", sink);
  }

  /** Finds a sink muted earlier, which may have come back under another number. */
  async function findOwned(key: string, { tool, id }: Ownership): Promise<Sink | null> {
    const sameId = await tool.read(id);
    return sameId?.key === key ? sameId : tool.find(key);
  }

  /** Returns false when the sink is present but refuses. */
  async function tryUnmute(key: string, ownership: Ownership): Promise<boolean> {
    const sink = await findOwned(key, ownership);
    if (!sink) return true;
    if (!sink.muted) {
      if (wasUnmutedExternally(sink, ownership)) {
        owned.delete(key);
        report("respect-external-unmute", sink);
      }
      return true;
    }
    const result = await ownership.tool.setMuted(sink.id, false);
    if (!result.ok) {
      log.warn("[output-mute] could not unmute the output", result.stderr);
      report("unmute-failed", sink);
      return false;
    }
    owned.delete(key);
    report("unmute", sink);
    return true;
  }

  async function unmuteOwned(): Promise<void> {
    for (const [key, ownership] of owned) {
      for (let attempt = 1; attempt <= UNMUTE_ATTEMPTS; attempt += 1) {
        if (attempt > 1) await pauseBeforeRetry();
        // Looks the sink up each time: its ID can pass to another sink during the pause.
        if (await tryUnmute(key, ownership)) break;
      }
    }
  }

  async function reconcile(): Promise<void> {
    cancelRecheck?.();
    cancelRecheck = null;
    if (desiredMuted) {
      await muteDefault();
    } else {
      await unmuteOwned();
      if (owned.size > 0 && restoreRechecksLeft === 0) abandonOwned();
    }
    if (desiredMuted || owned.size > 0) {
      cancelRecheck = scheduleRecheck(() => enqueue(recheck));
    }
  }

  async function recheck(): Promise<void> {
    if (!desiredMuted) restoreRechecksLeft -= 1;
    await reconcile();
  }

  function abandonOwned(): void {
    for (const [key, { id }] of owned) {
      owned.delete(key);
      report("abandon", { id, key, muted: null });
    }
  }

  function enqueue(task: () => Promise<void>): Promise<void> {
    queue = queue.then(task);
    return queue;
  }

  return {
    setDesiredMuted(nextDesiredMuted) {
      return enqueue(async () => {
        desiredMuted = nextDesiredMuted;
        handled.clear();
        restoreRechecksLeft = MAX_RESTORE_RECHECKS;
        await reconcile();
      });
    },
  };
}

type Run = (command: string, ...args: string[]) => Promise<CommandResult>;

function createWpctl(run: Run): SinkTool {
  async function read(target: string): Promise<Sink | null> {
    const inspected = await run("wpctl", "inspect", target);
    if (!inspected.ok) return null;
    const id = /^id\s+(\d+)\b/m.exec(inspected.stdout)?.[1];
    const name = parseWpctlProperty(inspected.stdout, "node.name");
    if (!id || !name) return null;
    const volume = await run("wpctl", "get-volume", id);
    if (!volume.ok || !/^Volume:/i.test(volume.stdout.trim())) return null;
    const profile = parseWpctlProperty(inspected.stdout, "api.bluez5.profile");
    return {
      id,
      key: profile ? `${name}@${profile}` : name,
      muted: /\[MUTED\]/i.test(volume.stdout),
    };
  }
  return {
    read,
    readDefault: () => read("@DEFAULT_AUDIO_SINK@"),
    async find(key) {
      const status = await run("wpctl", "status");
      for (const id of parseWpctlSinkIds(status.stdout)) {
        const sink = await read(id);
        if (sink?.key === key) return sink;
      }
      return null;
    },
    setMuted: (id, muted) => run("wpctl", "set-mute", id, muted ? "1" : "0"),
  };
}

function parseWpctlProperty(stdout: string, property: string): string | null {
  const line = stdout.split("\n").find((candidate) => {
    const [name] = candidate.replace("*", "").split("=");
    return name.trim() === property;
  });
  return /=\s*"([^"]+)"/.exec(line ?? "")?.[1] ?? null;
}

/** The audio sinks in `wpctl status`, whose first "Sinks" list is the audio one. */
function parseWpctlSinkIds(stdout: string): string[] {
  const sinks = /Sinks:\n(.*?)\n[^\n]*Sources:/s.exec(stdout)?.[1] ?? "";
  return [...sinks.matchAll(/^\D*(\d+)\. /gm)].map(([, id]) => id);
}

function createPactl(run: Run): SinkTool {
  async function read(name: string): Promise<Sink | null> {
    const mute = await run("pactl", "get-sink-mute", name);
    const state = /^Mute:\s*(yes|no)\b/im.exec(mute.stdout)?.[1];
    if (!mute.ok || !state) return null;
    return { id: name, key: name, muted: state.toLowerCase() === "yes" };
  }
  return {
    read,
    // A sink's name is both its address and its key here.
    find: read,
    async readDefault() {
      const defaultSink = await run("pactl", "get-default-sink");
      const name = defaultSink.stdout.trim();
      // Read by name, so the mute and its undo reach the same sink if the default moves.
      if (!defaultSink.ok || !name || name.startsWith("@")) return null;
      return read(name);
    },
    setMuted: (id, muted) => run("pactl", "set-sink-mute", id, muted ? "1" : "0"),
  };
}

function scheduleRecheckWithTimer(task: () => Promise<void>): () => void {
  const timer = setTimeout(() => void task(), RECHECK_INTERVAL_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

function runOsCommand(
  command: string,
  args: readonly string[],
  { timeoutMs, env }: CommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, env, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout, stderr: stderr || (error?.message ?? "") });
      },
    );
  });
}
