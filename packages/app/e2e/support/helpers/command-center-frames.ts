import { expect, type Page } from "@playwright/test";

/** What one painted frame of the Command Center showed. */
export interface CommandCenterFrame {
  /** The selected tab's label, or null while the Command Center is closed. */
  tab: string | null;
  skeleton: boolean;
  /** Each result row by test ID, top to bottom, with its top edge in CSS pixels. */
  rows: { id: string; top: number }[];
}

type FramesWindow = Window & {
  __commandCenterFrames?: { recording: boolean; frames: CommandCenterFrame[] };
};

const RESULT_ROW_PREFIXES = ["command-center-workspace-", "command-center-archived-agent-"];

/**
 * Samples the Command Center after every paint from now until the returned function stops it,
 * which resolves with each frame in order.
 */
export async function recordCommandCenterFrames(
  page: Page,
): Promise<() => Promise<CommandCenterFrame[]>> {
  await page.evaluate((prefixes) => {
    const framesWindow = window as FramesWindow;
    const recording = { recording: true, frames: [] as CommandCenterFrame[] };
    framesWindow.__commandCenterFrames = recording;
    const sample = (): CommandCenterFrame => {
      const panel = document.querySelector('[data-testid="command-center-panel"]');
      if (!panel) return { tab: null, skeleton: false, rows: [] };
      const tab = panel.querySelector('[data-testid="command-center-tabs"] [aria-selected="true"]');
      const rows: Element[] = [];
      for (const element of Array.from(panel.querySelectorAll("[data-testid]"))) {
        const id = element.getAttribute("data-testid") ?? "";
        if (!prefixes.some((prefix) => id.startsWith(prefix))) continue;
        if (rows.some((row) => row.contains(element))) continue;
        rows.push(element);
      }
      return {
        tab: tab?.textContent ?? null,
        skeleton: panel.querySelector('[data-testid="command-center-archived-skeleton"]') !== null,
        rows: rows.map((row) => ({
          id: row.getAttribute("data-testid") ?? "",
          top: Math.round(row.getBoundingClientRect().top),
        })),
      };
    };
    const loop = () => {
      if (!recording.recording) return;
      recording.frames.push(sample());
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, RESULT_ROW_PREFIXES);

  return async () =>
    page.evaluate(() => {
      const recording = (window as FramesWindow).__commandCenterFrames;
      if (!recording) return [];
      recording.recording = false;
      return recording.frames;
    });
}

/** The rows a frame shows, as `id@top` lines, for a readable diff. */
export function describeRows(frame: CommandCenterFrame): string[] {
  return frame.rows.map((row) => `${row.id}@${row.top}`);
}

/**
 * From the first frame the Command Center shows, it is on `tab` and shows either its skeleton or
 * the final rows at their final positions: no blank frame, no list painted and then replaced, and
 * no row that moves.
 */
export function expectFirstResultIsFinal(
  frames: readonly CommandCenterFrame[],
  tab: string,
): { final: string[]; skeletonFrames: number } {
  const open = frames.filter((frame) => frame.tab !== null);
  expect(open.length, "the Command Center never opened while recording").toBeGreaterThan(0);
  const final = describeRows(open[open.length - 1]);
  expect(final.length, "the settled frame shows no rows").toBeGreaterThan(0);
  open.forEach((frame, index) => {
    expect(frame.tab, `frame ${index} tab`).toBe(tab);
    if (frame.skeleton) {
      expect(frame.rows, `frame ${index} paints rows over its skeleton`).toEqual([]);
      return;
    }
    expect(describeRows(frame), `frame ${index} rows`).toEqual(final);
  });
  return { final, skeletonFrames: open.filter((frame) => frame.skeleton).length };
}
