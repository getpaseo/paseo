import type { Response } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getTerminalBufferText } from "../support/helpers/terminal-perf";

test("downloads the terminal renderer when the first terminal opens", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "terminal-renderer-loading-" });
  const scripts: Response[] = [];

  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (response.ok() && /\.(bundle|js)$/.test(pathname)) scripts.push(response);
  });

  try {
    await gotoWorkspace(page, workspace.workspaceId);
    const startupScripts = await Promise.all(
      scripts.map(async (response) => {
        const body = await response.body();
        return {
          path: new URL(response.url()).pathname,
          bytes: body.length,
          // This class name is present in xterm's JavaScript, including minified exports.
          hasRenderer: body.includes("xterm-helper-textarea"),
        };
      }),
    );
    const startupRenderer = startupScripts.filter((script) => script.hasRenderer);
    console.log("[terminal renderer] startup scripts:", JSON.stringify(startupScripts));
    expect(startupScripts.length).toBeGreaterThan(0);
    expect(startupRenderer, "xterm JavaScript should be absent at workspace startup").toEqual([]);

    const beforeOpen = scripts.length;
    await clickNewTerminal(page);
    const terminal = page.getByTestId("terminal-surface");
    await expect(terminal.locator(".xterm-helper-textarea")).toHaveCSS("position", "absolute", {
      timeout: 30_000,
    });
    await expect(terminal).toBeVisible({ timeout: 30_000 });
    const openScripts = scripts
      .slice(beforeOpen)
      .map((response) => new URL(response.url()).pathname);
    console.log("[terminal renderer] first open scripts:", JSON.stringify(openScripts));
    expect(openScripts).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\/terminal-pane(?:-[a-f0-9]+\.js|\.bundle)$/),
      ]),
    );

    await expect(page.getByTestId("terminal-attach-loading")).toBeHidden();
    await terminal.click();
    await terminal.pressSequentially("printf '%s%s\\n' PASEO_TERMINAL_ QA_READY");
    await terminal.press("Enter");
    await expect.poll(() => getTerminalBufferText(page)).toContain("PASEO_TERMINAL_QA_READY");
  } finally {
    await workspace.cleanup();
  }
});
