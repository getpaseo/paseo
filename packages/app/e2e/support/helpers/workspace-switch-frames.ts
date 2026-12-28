import type { Locator, Page } from "@playwright/test";

/** What the screen shows: whose chat, and the layout it is drawn in. */
export interface WorkspaceFrame {
  workspace: string | null;
  title: string | null;
  chatWidth: number;
  explorerWidth: number;
  /** Header buttons drawn under the Explorer toggle. */
  coveredByToggle: string[];
}

interface FrameWindow {
  readWorkspaceFrame: () => WorkspaceFrame;
  stopWorkspaceFrames: () => WorkspaceFrame[];
}

async function installFrameReader(page: Page): Promise<void> {
  await page.evaluate(() => {
    const shown = (testId: string): HTMLElement | null =>
      [...document.querySelectorAll<HTMLElement>(`[data-testid^="${testId}"]`)].find((element) =>
        element.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      ) ?? null;
    const width = (element: HTMLElement | null) =>
      Math.round(element?.getBoundingClientRect().width ?? 0);
    const deckEntry = "workspace-deck-entry-";

    const readCoveredButtons = (): string[] => {
      const toggle = shown("workspace-explorer-toggle");
      const shell = toggle?.closest<HTMLElement>('[data-testid="workspace-shell"]');
      if (!toggle || !shell) return [];
      const top = toggle.getBoundingClientRect();
      return [...shell.querySelectorAll<HTMLElement>('button, [role="button"]')]
        .filter((button) => !button.contains(toggle) && !toggle.contains(button))
        .filter((button) => button.checkVisibility({ visibilityProperty: true }))
        .filter((button) => {
          const under = button.getBoundingClientRect();
          return (
            under.left < top.right - 1 &&
            under.right > top.left + 1 &&
            under.top < top.bottom - 1 &&
            under.bottom > top.top + 1
          );
        })
        .map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "unnamed");
    };

    (window as unknown as FrameWindow).readWorkspaceFrame = () => ({
      workspace: shown(deckEntry)?.dataset.testid?.slice(deckEntry.length) ?? null,
      title: shown("workspace-header-title")?.textContent ?? null,
      chatWidth: width(shown("workspace-pane-main")),
      explorerWidth: width(shown("workspace-explorer-sidebar")),
      coveredByToggle: readCoveredButtons(),
    });
  });
}

/** What is on screen now that the page has nothing left to do. */
export async function readWorkspaceFrame(page: Page): Promise<WorkspaceFrame> {
  await installFrameReader(page);
  await pageIdle(page);
  return page.evaluate(() => (window as unknown as FrameWindow).readWorkspaceFrame());
}

async function pageIdle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((resolve) => requestIdleCallback(resolve)));
}

/**
 * Records every workspace screen the browser could paint until `stop`: one sample per animation
 * frame, and one after each DOM commit so the result does not depend on where a frame happens to
 * land. Consecutive identical samples are kept once, and samples with no workspace are left out.
 */
export async function recordWorkspaceFrames(
  page: Page,
): Promise<{ stop(): Promise<WorkspaceFrame[]> }> {
  await installFrameReader(page);
  await page.evaluate(() => {
    const frameWindow = window as unknown as FrameWindow;
    const frames: WorkspaceFrame[] = [];
    let recording = true;
    const sample = () => {
      const frame = frameWindow.readWorkspaceFrame();
      if (frame.workspace === null) return;
      if (JSON.stringify(frames.at(-1)) !== JSON.stringify(frame)) frames.push(frame);
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { attributes: true, childList: true, subtree: true });
    const onFrame = () => {
      if (!recording) return;
      sample();
      requestAnimationFrame(onFrame);
    };
    onFrame();
    frameWindow.stopWorkspaceFrames = () => {
      recording = false;
      observer.disconnect();
      return frames;
    };
  });
  return {
    async stop() {
      await pageIdle(page);
      return page.evaluate(() => (window as unknown as FrameWindow).stopWorkspaceFrames());
    },
  };
}

/**
 * Presses `first`, then `second` the moment `first` is highlighted. Fails if `first`'s workspace
 * reached the screen before the second press, because the presses then did not overlap.
 */
export async function pressBeforeSwitchLands(
  page: Page,
  first: Locator,
  second: Locator,
): Promise<void> {
  await installFrameReader(page);
  await first.evaluate(
    (firstRow: HTMLElement, secondRow) =>
      new Promise<void>((resolve, reject) => {
        const frameWindow = window as unknown as FrameWindow;
        const shownAtPress = frameWindow.readWorkspaceFrame().workspace;
        const observer = new MutationObserver(() => {
          if (firstRow.getAttribute("aria-selected") !== "true") return;
          observer.disconnect();
          if (frameWindow.readWorkspaceFrame().workspace !== shownAtPress) {
            reject(new Error("The first switch landed before the second press"));
            return;
          }
          (secondRow as HTMLElement).click();
          resolve();
        });
        observer.observe(document.body, { attributes: true, childList: true, subtree: true });
        firstRow.click();
      }),
    await second.elementHandle(),
  );
}
