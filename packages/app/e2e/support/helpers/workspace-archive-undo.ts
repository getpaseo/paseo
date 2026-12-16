import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Dialog, Page } from "@playwright/test";
import { expect } from "../fixtures";
import type { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { daemonWsRoutePattern } from "./daemon-port";
import { parseWsJsonFrame } from "./ws-frames";
import { getServerId } from "./server-id";
import { expectWorkspaceAbsentFromSidebar } from "./sidebar";

type DaemonClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

const UNDO_SHORTCUT = process.platform === "darwin" ? "Meta+Z" : "Control+Z";
const ARCHIVE_SHORTCUT =
  process.platform === "darwin" ? "Meta+Shift+Backspace" : "Control+Shift+Backspace";
/** The archived toast's lifetime, from `WORKSPACE_ARCHIVE_UNDO_WINDOW_MS`. */
const UNDO_WINDOW_MS = 6000;

export function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

export function rowArchiveButton(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-archive-button-${getServerId()}:${workspaceId}`);
}

export function rowKebab(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-kebab-${getServerId()}:${workspaceId}`);
}

export function undoButton(page: Page) {
  return page.getByRole("button", { name: /^Undo/ });
}

export async function workspaceTitleWidth(page: Page, workspaceId: string): Promise<number> {
  const box = await page
    .getByTestId(`sidebar-workspace-title-${getServerId()}:${workspaceId}`)
    .boundingBox();
  if (!box) throw new Error(`Title of ${workspaceId} is not laid out`);
  return box.width;
}

/** Archives a workspace with its row's hover button and waits for the undo toast. */
export async function archiveFromRowButton(page: Page, workspaceId: string): Promise<void> {
  page.once("dialog", (dialog) => void dialog.accept());
  await workspaceRow(page, workspaceId).hover();
  await rowArchiveButton(page, workspaceId).click();
  await expectWorkspaceAbsentFromSidebar(page, workspaceId);
  await expect(undoButton(page)).toBeVisible();
}

/** Drags the sidebar's edge past its minimum, leaving it as narrow as it goes. */
export async function resizeSidebarToMinimum(page: Page): Promise<void> {
  const handle = await page.getByTestId("left-sidebar-resize-handle").boundingBox();
  if (!handle) throw new Error("Sidebar resize handle is not laid out");
  const y = handle.y + handle.height / 2;
  await page.mouse.move(handle.x + handle.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(handle.x - 30, y, { steps: 8 });
  await page.mouse.move(10, y, { steps: 16 });
  await page.mouse.up();
  await expect
    .poll(async () => (await page.getByTestId("sidebar-footer").boundingBox())?.width)
    .toBeLessThanOrEqual(200);
}

export async function pressArchiveShortcut(page: Page): Promise<void> {
  await page.keyboard.press(ARCHIVE_SHORTCUT);
}

export async function pressUndoShortcut(page: Page): Promise<void> {
  await page.keyboard.press(UNDO_SHORTCUT);
}

/** Moves the page clock past the moment an unheld archived toast would have closed. */
export async function outlastUndoWindow(page: Page): Promise<void> {
  await page.clock.fastForward(UNDO_WINDOW_MS + 1000);
}

/** Waits until the host lists the workspace as active with no archive running on it. */
export async function expectHostWorkspaceSettledActive(
  client: DaemonClient,
  workspaceId: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const { entries } = await client.fetchWorkspaces();
        const entry = entries.find((candidate) => candidate.id === workspaceId);
        return entry ? { active: true, archiving: Boolean(entry.archivingAt) } : null;
      },
      { timeout: 30_000 },
    )
    .toEqual({ active: true, archiving: false });
}

export async function expectDirectoryPresence(directory: string, present: boolean): Promise<void> {
  await expect.poll(() => existsSync(directory), { timeout: 30_000 }).toBe(present);
}

export interface HeldArchiveRequest {
  waitForHeld(): Promise<void>;
  /** Sends the held request to the daemon naming a workspace it has no record of, so it refuses. */
  releaseForUnknownWorkspace(workspaceId: string): void;
}

/** Keeps the next archive request from reaching the daemon until the test releases it. */
export async function holdNextArchiveRequest(page: Page): Promise<HeldArchiveRequest> {
  let held: { request: SessionRequest; forward: (raw: string) => void } | null = null;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => {
      const request = parseSessionRequest(message);
      if (!held && request?.type === "archive_workspace_request") {
        held = { request, forward: (raw) => server.send(raw) };
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => browser.send(message));
  });
  return {
    waitForHeld: () => expect.poll(() => held !== null).toBe(true),
    releaseForUnknownWorkspace: (workspaceId) => {
      if (!held) throw new Error("No archive request is held");
      held.forward(JSON.stringify({ type: "session", message: { ...held.request, workspaceId } }));
    },
  };
}

interface SessionRequest {
  type: string;
  requestId: string;
  workspaceId: string;
}

function parseSessionRequest(message: string | Buffer): SessionRequest | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: SessionRequest }>(message);
  return envelope?.type === "session" ? (envelope.message ?? null) : null;
}

export interface GatedTeardown {
  /** The `paseo.json` config whose worktree teardown parks until released. */
  paseoConfig: Record<string, unknown>;
  expectStarted(): Promise<void>;
  release(): void;
}

/** A worktree teardown that parks an archive mid-flight, so an undo lands while it runs. */
export function createGatedTeardown(): GatedTeardown {
  const gateDir = mkdtempSync(path.join(tmpdir(), "archive-undo-gate-"));
  const startedPath = path.join(gateDir, "started");
  const releasePath = path.join(gateDir, "release");
  const teardown = `node -e "const fs=require('fs');fs.writeFileSync('${startedPath}','started');const timer=setInterval(()=>{if(fs.existsSync('${releasePath}'))clearInterval(timer)},20)"`;
  return {
    paseoConfig: { worktree: { teardown: [teardown] } },
    expectStarted: () => expectDirectoryPresence(startedPath, true),
    release: () => writeFileSync(releasePath, "release\n"),
  };
}

export function archivedToast(page: Page) {
  return page.getByTestId("workspace-archived-toast");
}

export interface SidebarListLayout {
  /** Bottom edge of the list's visible area. */
  listBottom: number;
  /** Bottom edges of the visible rows, the Archived header included, top to bottom. */
  rowBottoms: number[];
  rowHeight: number;
}

const SIDEBAR_LIST = "sidebar-project-workspace-list-scroll";
const SIDEBAR_ROWS =
  '[data-testid^="sidebar-workspace-row-"],[data-testid^="sidebar-project-row-"]';

/** Scrolls the sidebar's workspace list to its end and reads where its rows sit. */
export async function scrollSidebarListToEnd(page: Page): Promise<SidebarListLayout> {
  await page.getByTestId(SIDEBAR_LIST).evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  return readSidebarListLayout(page);
}

/** Reads where the sidebar list's rows sit, without scrolling it. */
export async function readSidebarListLayout(page: Page): Promise<SidebarListLayout> {
  return page.getByTestId(SIDEBAR_LIST).evaluate((element, selector) => {
    const visible = element.getBoundingClientRect();
    const rows = Array.from(element.querySelectorAll<HTMLElement>(selector))
      .map((row) => row.getBoundingClientRect())
      .filter((row) => row.height > 0 && row.bottom > visible.top && row.top < visible.bottom);
    return {
      listBottom: visible.bottom,
      rowBottoms: rows.map((row) => row.bottom).sort((a, b) => a - b),
      rowHeight: Math.min(...rows.map((row) => row.height)),
    };
  }, SIDEBAR_ROWS);
}

/** Records the last row's positions until the archive toast finishes fading out. */
export function recordLastRowDuringToastExpiry(page: Page): Promise<number[]> {
  return page.getByTestId(SIDEBAR_LIST).evaluate(
    (element, selector) =>
      new Promise<number[]>((resolve) => {
        const bottoms: number[] = [];
        const sample = () => {
          const rows = element.querySelectorAll<HTMLElement>(selector);
          const bottom = Math.max(...Array.from(rows, (row) => row.getBoundingClientRect().bottom));
          if (bottom !== bottoms.at(-1)) bottoms.push(bottom);
          if (document.querySelector('[data-testid="workspace-archived-toast"]')) {
            requestAnimationFrame(sample);
          } else {
            resolve(bottoms);
          }
        };
        sample();
      }),
    SIDEBAR_ROWS,
  );
}

/**
 * Answers the archive confirmation. It is a synchronous web `window.confirm()` that opens once the
 * host has listed what archiving would lose, and the click that opens it does not resolve until it
 * is answered, so answer it from the dialog event.
 */
export async function answerArchiveWarning(
  page: Page,
  answer: "accept" | "dismiss",
  openArchive: () => Promise<void>,
): Promise<Dialog> {
  const warning = page.waitForEvent("dialog", { timeout: 10_000 }).then(async (dialog) => {
    await (answer === "accept" ? dialog.accept() : dialog.dismiss());
    return dialog;
  });
  await openArchive();
  return await warning;
}

/** Archives the open workspace with its shortcut and answers the confirmation it raises. */
export function pressArchiveShortcutAnswering(
  page: Page,
  answer: "accept" | "dismiss",
): Promise<Dialog> {
  return answerArchiveWarning(page, answer, () => pressArchiveShortcut(page));
}

/** Dismisses every dialog from now on and keeps what each said, so a test can assert none opened. */
export function recordDialogs(page: Page): string[] {
  const messages: string[] = [];
  page.on("dialog", (dialog) => {
    messages.push(dialog.message());
    void dialog.dismiss();
  });
  return messages;
}
