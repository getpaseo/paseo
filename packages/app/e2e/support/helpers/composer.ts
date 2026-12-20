import { expect, type Locator, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { createTempGitRepo } from "./workspace";
import { connectSeedClient, type SeedDaemonClient } from "./seed-client";
import { gotoAppShell } from "./app";
import { connectWorkspaceSetupClient } from "./workspace-setup";
import { selectWorkspaceInSidebar } from "./sidebar";
import { getServerId } from "./server-id";
import { waitForTabBar } from "./launcher";
import { waitForSettledPosition } from "./sheet-layout";
import { installDaemonWebSocketGate } from "./daemon-websocket-gate";
import { installComposerTextReader } from "../composer-text.mjs";

export async function controlFileUploadCompletion(page: Page) {
  const gate = await installDaemonWebSocketGate(page);
  return {
    hold: () => gate.holdNextServerMessage("file.upload.response"),
    waitForUpload: () => gate.waitForHeldServerMessage("file.upload.response"),
    complete: () => gate.releaseHeldServerMessage("file.upload.response"),
  };
}

function composerInput(page: Page) {
  return page.getByRole("textbox", { name: "Message agent..." }).first();
}

/** The agent composer's text box, found by its role and accessible name. */
export function composerLocator(page: Page): Locator {
  return composerInput(page);
}

/**
 * The agent composer the user can see. Hidden panes and retained tabs keep their composers
 * mounted, so the first match in the page is not always on screen.
 */
export function visibleComposerLocator(page: Page): Locator {
  return visibleComposers(page).first();
}

/** Exactly one agent composer is on screen. */
export async function expectOneVisibleComposer(page: Page): Promise<void> {
  await expect(visibleComposers(page)).toHaveCount(1);
}

function visibleComposers(page: Page): Locator {
  return page.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true });
}

/**
 * A page means its agent composer. Pass a locator for any other composer text box, such as one
 * inside a pane, a dialog or a plugin surface, or one with a different label.
 */
export type ComposerTarget = Page | Locator;

function resolveComposer(target: ComposerTarget): Locator {
  return "goto" in target ? composerInput(target) : target;
}

/** The composer holds exactly this text. */
export async function expectComposerText(
  target: ComposerTarget,
  text: string | RegExp,
  options?: { timeout?: number },
): Promise<void> {
  const current = expect.poll(
    () => readComposerText(target),
    options?.timeout === undefined ? undefined : { timeout: options.timeout },
  );
  if (typeof text === "string") await current.toBe(text);
  else await current.toMatch(text);
}

/** The composer shows this placeholder while it is empty. */
export async function expectComposerPlaceholder(
  target: ComposerTarget,
  placeholder: string,
): Promise<void> {
  await expect(resolveComposer(target)).toHaveAttribute("aria-placeholder", placeholder);
}

/** The composer's current text, for specs that compute with it. Prefer `expectComposerText`. */
export async function readComposerText(target: ComposerTarget): Promise<string> {
  const composer = resolveComposer(target);
  await exposeComposerToPage(composer.page());
  const text = await composer.evaluate((element) => window.__readComposerText?.(element) ?? null);
  if (text === null) throw new Error("The composer target is not a composer text box");
  return text;
}

declare global {
  interface Window {
    __composerTextOf?: (node: Node) => string;
    __readComposerText?: (element: Element | null | undefined) => string | null;
    __readComposerSelection?: (element: Element | null | undefined) => ComposerSelection | null;
    __selectComposerRange?: (element: Element, selection: ComposerSelection) => void;
    __typeInComposer?: (element: Element, edit: ComposerTypedEdit) => void;
  }
}

/**
 * Installs the composer access every helper uses: `window.__readComposerText(element)`,
 * `window.__readComposerSelection(element)`, `window.__selectComposerRange(element, selection)` and
 * `window.__typeInComposer(element, edit)`. They are the one place that knows how the editor lays
 * out its text and selection: one paragraph per line, text offsets counting each line break as
 * one, and each pill as the source text it stands for. Code that runs inside the browser, such as
 * a frame recorder or a read in the same task as an action, calls them directly. Install them after the page has loaded and before that code
 * runs.
 */
export async function exposeComposerToPage(page: Page): Promise<void> {
  await page.evaluate(installComposerTextReader);
  await page.evaluate(() => {
    const editorOf = (element: Element | null | undefined): HTMLElement | null =>
      element instanceof HTMLElement && element.matches("[data-prompt-editor]") ? element : null;
    const linesOf = (editor: HTMLElement) => Array.from(editor.children);
    // A pill reads as the exact source text it stands for, such as `@"src/app.ts"`.
    const tokenSourceOf = (node: Node): string | null => {
      if (!(node instanceof Element)) return null;
      return node.getAttribute("data-token-source");
    };
    const textOf = (node: Node): string => {
      if (!window.__composerTextOf) throw new Error("The composer text reader is not installed");
      return window.__composerTextOf(node);
    };
    const offsetOf = (editor: HTMLElement, node: Node, offset: number): number => {
      const lines = linesOf(editor);
      if (node === editor) {
        return (
          lines
            .slice(0, offset)
            .reduce((total, line, index) => total + (index > 0 ? 1 : 0) + textOf(line).length, 0) +
          (offset > 0 && offset < lines.length ? 1 : 0)
        );
      }
      const lineIndex = lines.findIndex((line) => line.contains(node));
      const line = lines[lineIndex];
      if (!line) return 0;
      const before = document.createRange();
      before.setStart(line, 0);
      before.setEnd(node, offset);
      return (
        lines
          .slice(0, lineIndex)
          .reduce((total, previous) => total + textOf(previous).length + 1, 0) +
        textOf(before.cloneContents()).length
      );
    };
    // The DOM point `remaining` characters into `parent`, stepping over each pill as a whole.
    const pointIn = (parent: Node, remaining: number): [Node, number] | number => {
      for (const [index, child] of Array.from(parent.childNodes).entries()) {
        const source = tokenSourceOf(child);
        if (source !== null) {
          if (remaining === 0) return [parent, index];
          if (remaining <= source.length) return [parent, index + 1];
          remaining -= source.length;
          continue;
        }
        if (child.nodeType === Node.TEXT_NODE) {
          const length = (child.textContent ?? "").length;
          if (remaining <= length) return [child, remaining];
          remaining -= length;
          continue;
        }
        const inner = pointIn(child, remaining);
        if (typeof inner !== "number") return inner;
        remaining = inner;
      }
      return remaining;
    };
    const pointAt = (editor: HTMLElement, offset: number): [Node, number] => {
      let remaining = offset;
      const lines = linesOf(editor);
      for (const line of lines) {
        const length = textOf(line).length;
        if (remaining <= length) {
          const point = pointIn(line, remaining);
          return typeof point === "number" ? [line, 0] : point;
        }
        remaining -= length + 1;
      }
      const last = lines.at(-1) ?? editor;
      return [last, last.childNodes.length];
    };
    // The editor reads a moved selection on the browser's next selection event. Announcing it now
    // makes the editor, and the app, see the edit in the same task.
    const announceSelection = () => document.dispatchEvent(new Event("selectionchange"));
    const select = (editor: HTMLElement, selection: { start: number; end: number }) => {
      const [anchorNode, anchorOffset] = pointAt(editor, selection.start);
      const [focusNode, focusOffset] = pointAt(editor, selection.end);
      document.getSelection()?.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      announceSelection();
    };

    window.__readComposerSelection = (element) => {
      const editor = editorOf(element);
      const selection = document.getSelection();
      if (!editor || !selection?.anchorNode || !selection.focusNode) return null;
      if (!editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode))
        return null;
      const anchor = offsetOf(editor, selection.anchorNode, selection.anchorOffset);
      const focus = offsetOf(editor, selection.focusNode, selection.focusOffset);
      return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
    };
    window.__selectComposerRange = (element, selection) => {
      const editor = editorOf(element);
      if (!editor) throw new Error("The composer target is not a composer text box");
      select(editor, selection);
    };
    window.__typeInComposer = (element, edit) => {
      const editor = editorOf(element);
      if (!editor) throw new Error("The composer target is not a composer text box");
      editor.focus();
      document.getSelection()?.selectAllChildren(editor);
      if (edit.text.includes("\n")) {
        // Lines arrive as paragraphs together with their text, so no line reads as an Enter press.
        const escape = (line: string) =>
          line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const paragraphs = edit.text.split("\n").map((line) => `<p>${escape(line) || "<br>"}</p>`);
        document.execCommand("insertHTML", false, paragraphs.join(""));
      } else {
        document.execCommand("insertText", false, edit.text);
      }
      const caret = edit.caret ?? edit.text.length;
      select(editor, { start: caret, end: caret });
    };
  });
}

/** An edit applied as if typed: the resulting `text`. */
export interface ComposerTypedEdit {
  text: string;
  /** Where the caret lands. Defaults to the end of the text. */
  caret?: number;
}

/** An edit and the element to click before the app renders it. */
export interface ComposerEditAndClick {
  edit: ComposerTypedEdit;
  click: Locator;
}

/** Text to type and the key to press before the app renders it. */
export interface ComposerTextAndKey {
  text: string;
  key: string;
}

/** Where to move the caret and the key to press before the app renders the move. */
export interface ComposerCaretAndKey {
  offset: number;
  key: string;
}

/**
 * Replace the composer text and click `click` in the same task, so the click arrives before the
 * app has rendered the edit.
 */
export async function typeInComposerAndClickBeforeRender(
  target: ComposerTarget,
  { edit, click }: ComposerEditAndClick,
): Promise<void> {
  const composer = await resolveComposer(target).elementHandle();
  if (!composer) throw new Error("Composer input is not attached");
  await exposeComposerToPage(click.page());
  try {
    await click.evaluate(
      (clicked, { input, edit: change }) => {
        window.__typeInComposer?.(input, change);
        if (!(clicked instanceof HTMLElement)) {
          throw new Error("Click target is not an HTML element");
        }
        clicked.click();
      },
      { input: composer, edit },
    );
  } finally {
    await composer.dispose();
  }
}

/**
 * Replace the composer text with the caret at its end and press `key` one microtask later, before
 * the app has rendered the edit or filtered its suggestions. Resolves after the next frame.
 */
export async function typeInComposerAndPressBeforeRender(
  target: ComposerTarget,
  input: ComposerTextAndKey,
): Promise<void> {
  const composer = resolveComposer(target);
  await exposeComposerToPage(composer.page());
  await composer.evaluate(async (element, { text, key }) => {
    window.__typeInComposer?.(element, { text });
    await Promise.resolve();
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }, input);
}

/**
 * Move the caret to `offset` and press `key` in the same task, so the key arrives before the app
 * has rendered the caret move.
 */
export async function moveComposerCaretAndPressBeforeRender(
  target: ComposerTarget,
  { offset, key }: ComposerCaretAndKey,
): Promise<void> {
  const composer = resolveComposer(target);
  await exposeComposerToPage(composer.page());
  await composer.evaluate(
    (element, input) => {
      window.__selectComposerRange?.(element, { start: input.offset, end: input.offset });
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: input.key, bubbles: true, cancelable: true }),
      );
    },
    { offset, key },
  );
}

export async function expectComposerVisible(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  await expect(composerInput(page)).toBeVisible({
    timeout: options?.timeout ?? 15_000,
  });
}

export async function expectComposerDisabled(page: Page): Promise<void> {
  // A disabled composer is a read-only text box, which not.toBeEditable() reads.
  await expect(composerInput(page)).not.toBeEditable({ timeout: 10_000 });
}

export async function expectComposerEditable(page: Page): Promise<void> {
  await expect(composerInput(page)).toBeEditable({ timeout: 15_000 });
}

export async function expectComposerFocused(page: Page): Promise<void> {
  await expect(composerInput(page)).toBeFocused();
}

export async function expectComposerNotFocused(page: Page): Promise<void> {
  await expect(composerInput(page)).not.toBeFocused();
}

/** Blur the editor without anything else taking focus. */
export async function blurComposerInput(page: Page): Promise<void> {
  await composerInput(page).blur();
  await expectComposerNotFocused(page);
}

export async function submitMessage(page: Page, text: string): Promise<void> {
  const input = composerInput(page);
  await expect(input).toBeEditable({ timeout: 30_000 });
  await input.fill(text);
  await input.press("Enter");
}

/** The Send button works on compact screens, where Enter inserts a newline. */
export async function submitMessageWithButton(page: Page, text: string): Promise<void> {
  await fillComposerDraft(page, text);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
}

export async function fillComposerDraft(page: Page, text: string): Promise<void> {
  await composerInput(page).fill(text);
}

export async function typeIntoFocusedComposer(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text);
}

export async function sendDraftToQueue(page: Page): Promise<void> {
  await composerInput(page).press("Control+Enter");
}

/** Long-press the Send button: the composer takes the draft while the pointer is still down. */
export async function holdSendButton(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: label, exact: true }).hover();
  await page.mouse.down();
  await expectComposerText(page, "");
  await page.mouse.up();
}

export async function expectQueuedMessageButton(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Send queued message now" })).toBeVisible({
    timeout: 10_000,
  });
}

/** The composer's Stop button. Queued rows also have a Cancel button, so match the whole name. */
export function agentStopButton(page: Page) {
  return page.getByRole("button", { name: /^(stop|canceling) agent$/i });
}

export async function cancelAgent(page: Page): Promise<void> {
  const stopButton = agentStopButton(page).first();
  await expect(stopButton).toBeVisible({ timeout: 10_000 });
  await stopButton.click();
}

/** Escape is bound to the "agent.interrupt" keyboard shortcut. */
export async function pressInterruptShortcut(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
}

export async function openAttachmentMenu(page: Page): Promise<void> {
  await page.getByTestId("message-input-attach-button").filter({ visible: true }).first().click();
  await expect(
    page
      .getByTestId("message-input-attachment-menu")
      .or(page.getByTestId("message-input-attachment-menu-content")),
  ).toBeVisible({ timeout: 5_000 });
}

export async function expectAttachmentSheetRowsOnTitleRail(page: Page): Promise<void> {
  const title = page.getByText("Add attachment", { exact: true });
  const firstItemGlyph = page
    .getByRole("menuitem", { name: "Add image", exact: true })
    .locator("svg")
    .first();
  await waitForSettledPosition(title);
  const [titleBox, glyphBox] = await Promise.all([
    title.boundingBox(),
    firstItemGlyph.boundingBox(),
  ]);
  if (!titleBox || !glyphBox) {
    throw new Error("Attachment sheet geometry could not be measured");
  }
  expect(Math.abs(glyphBox.x - titleBox.x)).toBeLessThanOrEqual(1);
}

export async function expectAttachButtonDisabled(page: Page): Promise<void> {
  await expect(
    page.getByTestId("message-input-attach-button").filter({ visible: true }).first(),
  ).toBeDisabled({ timeout: 10_000 });
}

export async function attachImageFromMenu(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
  await openAttachmentMenu(page);
  await page.getByTestId("message-input-attachment-menu-item-image").click();
  const chooser = await chooserPromise;
  await chooser.setFiles([file]);
}

export async function expectAttachmentPill(page: Page, testID: string): Promise<void> {
  await expect(page.getByTestId(testID).first()).toBeVisible({
    timeout: 10_000,
  });
}

export async function attachFileFromMenu(
  page: Page,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  await openAttachmentMenu(page);
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Upload file", exact: true }).click();
  await (await chooserPromise).setFiles(file);
}

interface TransferFile {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

function createFileTransfer(page: Page, files: TransferFile[], text?: string) {
  return page.evaluateHandle(
    ({ entries, plainText }) => {
      const transfer = new DataTransfer();
      if (plainText !== undefined) transfer.setData("text/plain", plainText);
      for (const { name, mimeType, base64 } of entries) {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        transfer.items.add(new File([bytes], name, { type: mimeType }));
      }
      return transfer;
    },
    {
      entries: files.map(({ name, mimeType, buffer }) => ({
        name,
        mimeType,
        base64: buffer.toString("base64"),
      })),
      plainText: text,
    },
  );
}

/** Paste files, with optional plain text, and report whether the composer cancelled the paste. */
export async function pasteFilesIntoComposer(
  page: Page,
  files: TransferFile[],
  options?: { text?: string },
): Promise<boolean> {
  const clipboardData = await createFileTransfer(page, files, options?.text);
  try {
    const input = composerInput(page);
    await input.focus();
    return await input.evaluate((element, transfer) => {
      const event = new ClipboardEvent("paste", {
        clipboardData: transfer,
        bubbles: true,
        cancelable: true,
      });
      return !element.dispatchEvent(event);
    }, clipboardData);
  } finally {
    await clipboardData.dispose();
  }
}

export async function dropFileOnComposer(page: Page, file: TransferFile): Promise<void> {
  const dataTransfer = await createFileTransfer(page, [file]);

  const composerRoot = page.getByTestId("message-input-root").filter({ visible: true }).first();
  await expect(composerRoot).toBeVisible({ timeout: 10_000 });
  await composerRoot.dispatchEvent("dragenter", { dataTransfer });
  await composerRoot.dispatchEvent("dragover", { dataTransfer });
  await composerRoot.dispatchEvent("drop", { dataTransfer });
  await dataTransfer.dispose();
}

/** Remove an attachment through its X button, found by accessible label. */
export async function removeAttachmentPill(
  page: Page,
  pillTestId: string,
  removeAccessibilityLabel: string,
): Promise<void> {
  await page.getByTestId(pillTestId).first().hover();
  await page.getByRole("button", { name: removeAccessibilityLabel }).first().click();
}

export async function expectGithubAttachmentPill(
  page: Page,
  input: { number: number; title: string },
): Promise<void> {
  const pill = page.getByTestId("composer-github-attachment-pill").filter({ hasText: input.title });
  await expect(pill).toBeVisible({ timeout: 10_000 });
  await expect(pill).toContainText(`#${input.number}`);
  await expect(pill).toContainText(input.title);
}

export async function openImageLightbox(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open image attachment" }).first().click();
  await expect(page.getByTestId("attachment-lightbox-close")).toBeVisible({
    timeout: 5_000,
  });
}

export async function closeImageLightbox(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("attachment-lightbox-close")).not.toBeVisible({
    timeout: 5_000,
  });
}

export async function openGithubPickerFromMenu(page: Page): Promise<void> {
  await openAttachmentMenu(page);
  await page.getByTestId("message-input-attachment-menu-item-github").click();
  await expect(page.getByTestId("combobox-desktop-container")).toBeVisible({
    timeout: 5_000,
  });
}

/** Open picker, type a query, wait for the matching option by id (e.g. "issue:3", "change_request:1"), and click it. */
export async function selectGithubOption(
  page: Page,
  searchTerm: string,
  optionId: string,
): Promise<void> {
  await openGithubPickerFromMenu(page);
  const searchInput = page.getByPlaceholder("Search issues and PRs...");
  await expect(searchInput).toBeVisible({ timeout: 5_000 });
  await searchInput.fill(searchTerm);
  const option = page.getByTestId(`composer-github-option-${optionId}`);
  await expect(option).toBeVisible({ timeout: 15_000 });
  await option.click();
}

export interface MockAgentSetup {
  client: SeedDaemonClient;
  repo: Awaited<ReturnType<typeof createTempGitRepo>>;
  workspaceId: string;
  agentId: string;
  cleanup: () => Promise<void>;
}

/** Create a temp repo, start a mock agent, navigate to it, and wait for it to be running. */
export async function startRunningMockAgent(
  page: Page,
  opts: {
    prefix: string;
    model: string;
    prompt: string;
    featureValues?: Record<string, unknown>;
  },
): Promise<MockAgentSetup> {
  const serverId = getServerId();

  const repo = await createTempGitRepo(opts.prefix);
  const client = await connectSeedClient();
  const createdWorkspace = await client.createWorkspace({
    source: { kind: "directory", path: repo.path },
  });
  if (!createdWorkspace.workspace) {
    throw new Error(createdWorkspace.error ?? "Failed to create workspace");
  }
  const workspace = createdWorkspace.workspace;
  const agent = await client.createAgent({
    provider: "mock",
    cwd: repo.path,
    workspaceId: workspace.id,
    model: opts.model,
    featureValues: opts.featureValues,
  });
  const agentUrl = `${buildHostWorkspaceRoute(
    serverId,
    workspace.id,
  )}?open=${encodeURIComponent(`agent:${agent.id}`)}`;
  await page.goto(agentUrl);
  await expectComposerVisible(page);
  await client.sendAgentMessage(agent.id, opts.prompt);
  await expect(agentStopButton(page).first()).toBeVisible({ timeout: 30_000 });
  return {
    client,
    repo,
    workspaceId: workspace.id,
    agentId: agent.id,
    cleanup: async () => {
      await client.removeProject(workspace.projectId).catch(() => undefined);
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  };
}

export interface GithubWorkspaceHandle {
  cleanup: () => Promise<void>;
}

/** Open a workspace backed by an existing repo path (e.g. a cloned GitHub repo). */
export async function openGithubWorkspace(
  page: Page,
  repoPath: string,
): Promise<GithubWorkspaceHandle> {
  const client = await connectWorkspaceSetupClient();
  const createdWorkspace = await client.createWorkspace({
    source: { kind: "directory", path: repoPath },
  });
  if (!createdWorkspace.workspace) {
    throw new Error(createdWorkspace.error ?? `Failed to create workspace ${repoPath}`);
  }
  const workspace = createdWorkspace.workspace;
  await gotoAppShell(page);
  await selectWorkspaceInSidebar(page, workspace.id);
  await waitForTabBar(page);
  return {
    cleanup: async () => {
      if (workspace.projectId) {
        await client.removeProject(workspace.projectId).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
    },
  };
}

export const COMPOSER_TEST_IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export async function attachComposerTestImage(page: Page): Promise<void> {
  await attachImageFromMenu(page, {
    name: "fullscreen.png",
    mimeType: "image/png",
    buffer: Buffer.from(COMPOSER_TEST_IMAGE_BASE64, "base64"),
  });
}

export async function pasteComposerTestImage(page: Page): Promise<boolean> {
  return composerInput(page).evaluate((input, base64) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", {
      clipboardData,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }, COMPOSER_TEST_IMAGE_BASE64);
}

export async function enterComposerFullscreen(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Fullscreen", exact: true }).click();
}
export async function exitComposerFullscreen(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Exit fullscreen", exact: true }).click();
}
export async function resizeComposerViewport(
  page: Page,
  orientation: "portrait" | "landscape" | "short",
): Promise<void> {
  const sizes = {
    portrait: { width: 390, height: 844 },
    landscape: { width: 844, height: 390 },
    short: { width: 390, height: 390 },
  };
  await page.setViewportSize(sizes[orientation]);
  // Before the app has loaded there is no layout to wait for.
  if (page.url() === "about:blank") return;
  // The shell and editor survive the breakpoint. Wait for the shell's layout
  // marker to update before interacting with the resized composer.
  await expect(
    page.getByTestId(orientation === "landscape" ? "wide-shell" : "compact-shell"),
  ).toBeVisible();
}
export async function selectComposerDraftRange(
  page: Page,
  start: number,
  end: number,
): Promise<void> {
  await composerInput(page).focus();
  await exposeComposerToPage(page);
  await composerInput(page).evaluate(
    (element, selection) => window.__selectComposerRange?.(element, selection),
    { start, end },
  );
}
export interface ComposerSelection {
  start: number;
  end: number;
}

/**
 * The composer's selection as text offsets, or null while the page's selection is outside it, as
 * when a replacement editor has not restored its caret yet. A caret has `start === end`.
 */
export async function readComposerSelection(
  target: ComposerTarget,
): Promise<ComposerSelection | null> {
  const composer = resolveComposer(target);
  await exposeComposerToPage(composer.page());
  return composer.evaluate((element) => window.__readComposerSelection?.(element) ?? null);
}

export async function expectComposerDraftSelection(
  target: ComposerTarget,
  start: number,
  end: number,
): Promise<void> {
  await expect.poll(() => readComposerSelection(target)).toEqual({ start, end });
}
export async function expectComposerFullscreenControls(page: Page): Promise<void> {
  await expect(page.getByRole("button", { name: "Exit fullscreen", exact: true })).toBeVisible();
  await expect(page.getByTestId("composer-fullscreen").getByRole("button")).toHaveCount(2);
  await expect(composerInput(page)).toHaveCount(1);
}
/** The fullscreen frame and its submit button sit inside the browser's visible viewport. */
export async function expectComposerFullscreenFitsVisibleViewport(
  page: Page,
  submitLabel = "Send message",
): Promise<void> {
  await expect
    .poll(() =>
      page.getByTestId("composer-fullscreen").evaluate((element, label) => {
        const viewport = window.visualViewport!;
        const frame = element.getBoundingClientRect();
        const send = element.querySelector(`[aria-label="${label}"]`)!.getBoundingClientRect();
        return {
          frameFits:
            Math.abs(frame.top - viewport.offsetTop) < 1 &&
            Math.abs(frame.left - viewport.offsetLeft) < 1 &&
            Math.abs(frame.height - viewport.height) < 1 &&
            Math.abs(frame.width - viewport.width) < 1,
          sendFits:
            send.top >= viewport.offsetTop &&
            send.bottom <= viewport.offsetTop + viewport.height &&
            send.left >= viewport.offsetLeft &&
            send.right <= viewport.offsetLeft + viewport.width,
        };
      }, submitLabel),
    )
    .toEqual({ frameFits: true, sendFits: true });
}
export async function sendComposerWithButton(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Send message", exact: true }).click();
}
export async function queueComposerWithButton(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Queue message", exact: true }).click();
}
export async function configureComposerQueueSend(page: Page): Promise<void> {
  await page.addInitScript(() =>
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ sendBehavior: "queue" })),
  );
}

export async function configureComposerInterruptSend(page: Page): Promise<void> {
  await page.addInitScript(() =>
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ sendBehavior: "interrupt" })),
  );
}

/** Drive the real tab chooser's commands even when fullscreen covers its pointer surface.
 * This exercises retained activity changes, not a claim that covered chrome is clickable.
 */
/** Needs a desktop-width viewport: compact layouts have no keyboard shortcuts. */
export async function switchComposerTabWithKeyboard(
  page: Page,
  direction: "previous" | "next",
): Promise<void> {
  await page.keyboard.press(
    direction === "previous" ? "Alt+Shift+BracketLeft" : "Alt+Shift+BracketRight",
  );
}
export async function expectWorkspaceHeaderHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-tab-switcher-trigger")).toHaveCount(0);
}
export async function expectWorkspaceHeaderVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-tab-switcher-trigger")).toBeVisible();
}

export async function activateRetainedComposerTab(page: Page, title: string): Promise<void> {
  await page
    .getByTestId("workspace-tab-switcher-trigger")
    .evaluate((element) => (element as HTMLElement).click());
  const option = page.getByText(title, { exact: true }).filter({ visible: true }).last();
  await expect(option).toBeVisible();
  await option.evaluate((element) => (element as HTMLElement).click());
}

interface ComposerGeometryFrame {
  input: number;
  root: number;
}

export async function recordVisibleComposerGeometry(page: Page): Promise<void> {
  await page.evaluate(() => {
    const frames: ComposerGeometryFrame[] = [];
    Reflect.set(window, "__composerGeometryFrames", frames);
    let running = true;
    const tick = () => {
      if (!running) return;
      for (const root of document.querySelectorAll('[data-testid="message-input-root"]')) {
        if (root.getClientRects().length === 0) continue;
        const input = root.querySelector("[data-prompt-editor]");
        if (input)
          frames.push({
            input: input.getBoundingClientRect().height,
            root: root.getBoundingClientRect().height,
          });
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    Reflect.set(window, "__stopComposerGeometry", () => {
      running = false;
    });
  });
}
export async function expectNoCollapsedVisibleComposer(page: Page): Promise<void> {
  const frames = await page.evaluate((): ComposerGeometryFrame[] => {
    Reflect.get(window, "__stopComposerGeometry")?.();
    return Reflect.get(window, "__composerGeometryFrames");
  });
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.filter((frame) => frame.root < 42 || frame.input < 42)).toEqual([]);
}

/** Exercise the quick-return race before a hidden pane gets a rendering frame. */
export async function roundTripComposerTabBeforePaint(
  page: Page,
  activeChatTitle: string,
): Promise<void> {
  const activeTab = page.getByRole("button", {
    name: activeChatTitle,
    exact: true,
  });
  await expect(activeTab).toHaveAttribute("aria-selected", "true");
  const result = await activeTab.evaluate((tab) => {
    const editor = document.activeElement;
    return new Promise<{ returnedBeforePaint: boolean; focused: boolean }>((resolve) => {
      let switchedAway = false;
      let painted = false;
      let frame = 0;
      const shortcut = (code: "BracketLeft" | "BracketRight") => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: code === "BracketLeft" ? "{" : "}",
            code,
            altKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      };
      // Watch selection commits without reading layout: a layout read could make
      // Chromium blur the hidden editor and erase the condition under test.
      const observer = new MutationObserver(() => {
        if (!switchedAway && tab.getAttribute("aria-selected") === "false") {
          switchedAway = true;
          frame = requestAnimationFrame(() => {
            painted = true;
          });
          // Deliver the return shortcut before rendering, without a Playwright
          // round trip allowing the browser to paint the inactive tab first.
          shortcut("BracketRight");
        } else if (switchedAway && tab.getAttribute("aria-selected") === "true") {
          observer.disconnect();
          cancelAnimationFrame(frame);
          return resolve({
            returnedBeforePaint: !painted,
            focused: document.activeElement === editor,
          });
        }
      });
      observer.observe(tab, {
        attributes: true,
        attributeFilter: ["aria-selected"],
      });
      shortcut("BracketLeft");
    });
  });
  expect(
    result.returnedBeforePaint,
    "tab round trip must finish before rendering the hidden pane",
  ).toBe(true);
  expect(result.focused, "returning on touch must leave the composer unfocused").toBe(false);
}

/** Paste the supplied clipboard formats through the browser's normal paste command. */
export async function pasteClipboardIntoComposer({
  page,
  html,
  text,
  png,
}: {
  page: Page;
  html?: string;
  text?: string;
  png?: Buffer;
}): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(
    async ({ text: plainText, html: richHtml, pngBase64 }) => {
      const formats: Record<string, Blob> = {};
      if (plainText !== undefined)
        formats["text/plain"] = new Blob([plainText], { type: "text/plain" });
      if (richHtml !== undefined)
        formats["text/html"] = new Blob([richHtml], { type: "text/html" });
      if (pngBase64 !== undefined) {
        const bytes = Uint8Array.from(atob(pngBase64), (char) => char.charCodeAt(0));
        formats["image/png"] = new Blob([bytes], { type: "image/png" });
      }
      await navigator.clipboard.write([new ClipboardItem(formats)]);
    },
    { text, html, pngBase64: png?.toString("base64") },
  );
  await composerInput(page).press("ControlOrMeta+v");
}

export async function undoComposerEdit(page: Page): Promise<void> {
  await composerInput(page).press("ControlOrMeta+z");
}
export async function redoComposerEdit(page: Page): Promise<void> {
  await composerInput(page).press("ControlOrMeta+Shift+z");
}

/** Reuse the actual response Copy action and the browser's native paste. */
export async function copyLatestTurnIntoComposer(page: Page): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy turn", exact: true }).last().click();
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  await composerInput(page).fill("");
  await composerInput(page).press("ControlOrMeta+v");
}
