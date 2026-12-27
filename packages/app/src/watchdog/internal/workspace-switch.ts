type Fields = Record<string, string>;

export interface SwitchTouchDownSample {
  serverId: string;
  workspaceId: string;
  touchDownJsMs?: number;
  nativeTimestampMs?: number;
  warmStartMs?: number;
  warmEndMs?: number;
  outcome: string;
}

export interface SwitchPressContext {
  serverId: string;
  workspaceId: string;
  fingerUpNativeMs?: number;
}

export interface SwitchTimelineReadSample {
  source: string;
  durationMs?: number;
}

interface RecordedTouchDown {
  serverId: string;
  workspaceId: string;
  touchDownJsMs: number;
  nativeTouchDownMs?: number;
  warmStartMs?: number;
  warmEndMs?: number;
  warmDurationMs?: number;
  outcome: string;
}

/**
 * Converts a native touch event timestamp to the diagnostics JS monotonic clock when both share
 * the same monotonic epoch (e.g. Android MotionEvent.eventTime and RN performance.now() both use
 * CLOCK_MONOTONIC in ms). Rejects foreign clock epochs (such as Unix wall-clock timestamps).
 */
function convertNativeTimestamp(
  nativeTimestampMs: number | undefined,
  jsNowMs: number,
): number | undefined {
  if (nativeTimestampMs === undefined || !Number.isFinite(nativeTimestampMs)) return undefined;
  const lagMs = jsNowMs - nativeTimestampMs;
  if (lagMs < -5 || lagMs > 60_000) return undefined;
  return lagMs < 0 ? jsNowMs : nativeTimestampMs;
}

export function createSwitchDiagnostics(
  record: (name: string, fields: Fields, at?: number) => void,
  build: { reactProfiling: boolean; pressClocks: () => Fields; now: () => number },
) {
  function start(id: number) {
    return {
      id,
      committed: false,
      rowsReported: false,
      ready: false,
      count: 0,
      totalMs: 0,
      mark(name: string, fields?: Fields, at?: number) {
        record("workspace.switch." + name, { switchId: String(id), ...fields }, at);
      },
    };
  }
  let current: ReturnType<typeof start> | undefined;
  let lastTouchDown: RecordedTouchDown | undefined;
  const diagnostics = {
    touchDown(input: SwitchTouchDownSample) {
      const at = input.touchDownJsMs ?? build.now();
      const nativeTouchDownMs = convertNativeTimestamp(input.nativeTimestampMs, at);
      const warmDurationMs =
        input.warmStartMs !== undefined && input.warmEndMs !== undefined
          ? Math.max(0, input.warmEndMs - input.warmStartMs)
          : undefined;
      lastTouchDown = {
        serverId: input.serverId,
        workspaceId: input.workspaceId,
        touchDownJsMs: at,
        nativeTouchDownMs,
        warmStartMs: input.warmStartMs,
        warmEndMs: input.warmEndMs,
        warmDurationMs,
        outcome: input.outcome,
      };
      const fields: Fields = { outcome: input.outcome };
      if (input.warmStartMs !== undefined) fields.warmStartMs = String(input.warmStartMs);
      if (input.warmEndMs !== undefined) fields.warmEndMs = String(input.warmEndMs);
      if (warmDurationMs !== undefined) fields.warmDurationMs = String(warmDurationMs);
      if (nativeTouchDownMs !== undefined) {
        fields.nativeTouchDownMs = String(nativeTouchDownMs);
        fields.touchDownQueueDelayMs = String(Math.max(0, at - nativeTouchDownMs));
      }
      record("workspace.touch_down", fields, at);
    },
    begin(id: number, pressMs?: number, context?: SwitchPressContext) {
      current = start(id);
      const pressAt = pressMs ?? build.now();
      const fields: Fields = { ...build.pressClocks() };
      const fingerUpJsMs = convertNativeTimestamp(context?.fingerUpNativeMs, pressAt);
      if (fingerUpJsMs !== undefined) {
        fields.fingerUpJsMs = String(fingerUpJsMs);
        fields.pressQueueDelayMs = String(Math.max(0, pressAt - fingerUpJsMs));
      }
      const matchedTouchDown =
        context &&
        lastTouchDown &&
        lastTouchDown.serverId === context.serverId &&
        lastTouchDown.workspaceId === context.workspaceId
          ? lastTouchDown
          : undefined;
      lastTouchDown = undefined;
      if (matchedTouchDown) {
        fields.touchDownJsMs = String(matchedTouchDown.touchDownJsMs);
        if (matchedTouchDown.nativeTouchDownMs !== undefined) {
          fields.nativeTouchDownJsMs = String(matchedTouchDown.nativeTouchDownMs);
        }
        const holdStart = matchedTouchDown.nativeTouchDownMs ?? matchedTouchDown.touchDownJsMs;
        const holdEnd = fingerUpJsMs ?? pressAt;
        fields.holdMs = String(Math.max(0, holdEnd - holdStart));
        fields.warmOutcome = matchedTouchDown.outcome;
        if (matchedTouchDown.warmStartMs !== undefined) {
          fields.warmStartMs = String(matchedTouchDown.warmStartMs);
        }
        if (matchedTouchDown.warmEndMs !== undefined) {
          fields.warmEndMs = String(matchedTouchDown.warmEndMs);
        }
        if (matchedTouchDown.warmDurationMs !== undefined) {
          fields.warmDurationMs = String(matchedTouchDown.warmDurationMs);
        }
      }
      current.mark("press", fields, pressMs);
    },
    timelineRead(info: SwitchTimelineReadSample) {
      current?.mark("timeline_read", {
        source: info.source,
        hitHeld: String(info.source === "held"),
        ...(info.durationMs !== undefined ? { durationMs: String(info.durationMs) } : {}),
      });
    },
    cover(covering: boolean) {
      current?.mark(covering ? "cover_on" : "cover_off");
    },
    committed(id: number) {
      if (current?.id !== id || current.committed) return;
      const attempt = current;
      attempt.committed = true;
      queueMicrotask(() => {
        if (current === attempt) attempt.mark("first_task_end");
      });
    },
    rows(id: number, count: number) {
      if (current?.id !== id || current.rowsReported) return;
      current.rowsReported = true;
      current.mark("first_commit_rows", { count: String(count) });
    },
    laidOut() {
      current?.mark("probe_laid_out");
    },
    listReady(id: number) {
      if (current?.id !== id || current.ready) return;
      current.ready = true;
      current.mark("list_ready");
    },

    finish() {
      if (!current) return;
      // Without the profiling renderer React reports no commits, so a zero would be invented.
      const commits = build.reactProfiling
        ? {
            smallCommitCount: String(current.count),
            smallCommitTotalMs: String(current.totalMs),
          }
        : undefined;
      current.mark("finished", commits);
      current = undefined;
    },
  };
  return {
    diagnostics,
    appCommit(duration: number, slow: boolean) {
      if (!current) return;
      // The App profiler runs after the probe and all mounted row layout effects.
      if (current.committed && !current.rowsReported) diagnostics.rows(current.id, 0);
      if (!slow) {
        current.count++;
        current.totalMs += duration;
      }
    },
  };
}
