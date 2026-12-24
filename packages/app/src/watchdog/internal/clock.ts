/**
 * Pairs the JS clock with the native one so JS events can be placed among native frame events.
 * The read with the shortest round trip bounds the pairing error most tightly.
 */
export function pairClocks(now: () => number, elapsedMs: () => number): Record<string, string> {
  let best = { mono: 0, js: 0, error: Infinity };
  for (let read = 0; read < 3; read++) {
    const before = now();
    const mono = elapsedMs();
    const error = (now() - before) / 2;
    if (error < best.error) best = { mono, js: before + error, error };
  }
  return {
    clockMonoMs: String(best.mono),
    clockJsMonoMs: String(best.js),
    clockErrorMs: String(best.error),
  };
}
