import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** Launch phases, each measured in ms from the start of the launch. */
export interface ClaudeLaunchPhases {
  /** Launch start minus turn start. Negative when Claude was already starting before the turn. */
  startedAfterTurnMs: number;
  optionsBuiltMs?: number;
  spawnedMs?: number;
  flagsAppliedMs?: number;
  initMs?: number;
  /** The first output of the first foreground turn this launch served. */
  firstOutputMs: number;
}

export interface ClaudeTurnTimingReport {
  turnId: string;
  /** From the turn's start to Claude's first stream event or assistant message. */
  firstOutputMs: number;
  /** Present on the first turn a launch serves: the cold start that turn waited on. */
  launch?: ClaudeLaunchPhases;
}

type LaunchMark = "optionsBuilt" | "spawned" | "flagsApplied" | "init";

interface PendingLaunch {
  startedAt: number;
  marks: Partial<Record<LaunchMark, number>>;
}

/**
 * Measures how long a foreground turn waits for Claude's first output, and which part of
 * that was starting the Claude process. Logs only; nothing reads it back.
 */
export class ClaudeTurnTiming {
  private launch: PendingLaunch | null = null;
  private turn: { id: string; startedAt: number } | null = null;

  private readonly now: () => number;

  /** `clock` returns ms, such as performance.now(); reported values are whole ms. */
  constructor(clock: () => number) {
    this.now = () => Math.round(clock());
  }

  launchStarted(): void {
    this.launch = { startedAt: this.now(), marks: {} };
  }

  markLaunch(mark: LaunchMark): void {
    if (this.launch && this.launch.marks[mark] === undefined) {
      this.launch.marks[mark] = this.now() - this.launch.startedAt;
    }
  }

  turnStarted(turnId: string): void {
    this.turn = { id: turnId, startedAt: this.now() };
  }

  /**
   * Returns a report on a turn's first output, once per turn. `activeTurnId` is the foreground
   * turn now running: output after that turn ended (canceled, failed) is not its first output.
   */
  observe(message: SDKMessage, activeTurnId: string | null): ClaudeTurnTimingReport | null {
    if (message.type === "system" && message.subtype === "init") {
      this.markLaunch("init");
      return null;
    }
    if (message.type !== "stream_event" && message.type !== "assistant") return null;
    const turn = this.turn;
    if (!turn || turn.id !== activeTurnId) return null;
    this.turn = null;
    const now = this.now();
    const report: ClaudeTurnTimingReport = { turnId: turn.id, firstOutputMs: now - turn.startedAt };
    const launch = this.launch;
    if (launch) {
      this.launch = null;
      report.launch = {
        startedAfterTurnMs: launch.startedAt - turn.startedAt,
        optionsBuiltMs: launch.marks.optionsBuilt,
        spawnedMs: launch.marks.spawned,
        flagsAppliedMs: launch.marks.flagsApplied,
        initMs: launch.marks.init,
        firstOutputMs: now - launch.startedAt,
      };
    }
    return report;
  }
}
