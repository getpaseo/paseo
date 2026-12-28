import { expect, type Page } from "@playwright/test";
import type { DaemonWebSocketGate } from "./daemon-websocket-gate";
import { visibleTerminal } from "./terminal-dsl";

interface TerminalDisconnectWindow extends Window {
  __keptTerminal?: unknown;
  __terminalNotices?: string[];
  __terminalNoticeObserver?: MutationObserver;
}

const HOST_NOT_CONNECTED = "Host is not connected";
/** What a kept terminal must never show, not even for a frame. */
const FORBIDDEN_NOTICES = [HOST_NOT_CONNECTED, "Terminal not found", "Terminal exited"];

function reconnectingPill(page: Page) {
  return page.getByTestId("terminal-reconnecting-toast").filter({ visible: true });
}

/** Cuts the app off from its host. `gate.restore()` lets it back in. */
export async function disconnectTerminalHost(gate: DaemonWebSocketGate): Promise<void> {
  await gate.drop();
  await gate.waitForBlockedConnection();
}

export async function expectTerminalReconnecting(page: Page): Promise<void> {
  await expect(visibleTerminal(page)).toHaveCount(1);
  await expect(page.getByText(HOST_NOT_CONNECTED)).toHaveCount(0);
  await expect(reconnectingPill(page)).toHaveText("Reconnecting");
}

export async function expectTerminalReconnected(
  page: Page,
  options: { timeout?: number } = {},
): Promise<void> {
  await expect(reconnectingPill(page)).toHaveCount(0, { timeout: options.timeout ?? 20_000 });
  await expect(visibleTerminal(page)).toHaveCount(1);
}

/** Marks the view on screen, for `expectKeptTerminalView` to recognize it later. */
export async function rememberTerminalView(page: Page): Promise<void> {
  const remembered = await page.evaluate(() => {
    const terminal = window.__paseoTerminal;
    if (!terminal) return false;
    (window as TerminalDisconnectWindow).__keptTerminal = terminal;
    return true;
  });
  expect(remembered).toBe(true);
}

export async function expectKeptTerminalView(page: Page): Promise<void> {
  const kept = await page.evaluate(() => {
    const remembered = (window as TerminalDisconnectWindow).__keptTerminal;
    return Boolean(remembered) && window.__paseoTerminal === remembered;
  });
  expect(kept).toBe(true);
}

/** Records every error or attach overlay that appears from now on, however briefly. */
export async function watchTerminalNotices(page: Page): Promise<{ seen(): Promise<string[]> }> {
  await page.evaluate((forbidden) => {
    const win = window as TerminalDisconnectWindow;
    win.__terminalNoticeObserver?.disconnect();
    const notices: string[] = [];
    win.__terminalNotices = notices;
    const record = (notice: string) => {
      if (!notices.includes(notice)) notices.push(notice);
    };
    const observer = new MutationObserver(() => {
      const text = document.body.textContent ?? "";
      for (const notice of forbidden) if (text.includes(notice)) record(notice);
      if (document.querySelector('[data-testid="terminal-attach-loading"]')) record("attaching");
      if (document.querySelector('[data-testid="terminal-stream-error"]')) record("error row");
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    win.__terminalNoticeObserver = observer;
  }, FORBIDDEN_NOTICES);
  return {
    seen: () =>
      page.evaluate(() => {
        const win = window as TerminalDisconnectWindow;
        win.__terminalNoticeObserver?.disconnect();
        win.__terminalNoticeObserver = undefined;
        return win.__terminalNotices ?? ["page lost"];
      }),
  };
}
