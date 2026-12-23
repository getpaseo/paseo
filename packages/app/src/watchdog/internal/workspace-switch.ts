type Fields = Record<string, string>;

export function createSwitchDiagnostics(
  record: (name: string, fields: Fields, at?: number) => void,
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
  const diagnostics = {
    begin(id: number, pressMs?: number) {
      current = start(id);
      current.mark("press", undefined, pressMs);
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
      current.mark("finished", {
        smallCommitCount: String(current.count),
        smallCommitTotalMs: String(current.totalMs),
      });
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
