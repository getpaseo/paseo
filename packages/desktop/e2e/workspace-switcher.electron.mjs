import { expect } from "@playwright/test";

async function switchToWorkspace(page, serverId, workspaceId) {
  const row = page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${workspaceId}$`), { timeout: 30_000 });
  await expect(row).toHaveAttribute("aria-selected", "true");
}

async function sendNativeElectronKey(evaluateMain, input) {
  return evaluateMain(`
    const { webContents } = process.mainModule.require("electron");
    const focused =
      webContents.getFocusedWebContents() ??
      (win.webContents.focusedFrame !== null ? win.webContents : null);
    if (!focused) {
      throw new Error("No focused WebContents available for sendInputEvent");
    }
    focused.sendInputEvent(${JSON.stringify(input)});
    return { id: focused.id, type: focused.getType() };
  `);
}

async function focusGuestWebview(page, evaluateMain, browserId) {
  const webview = page.locator(`webview[data-paseo-browser-id="${browserId}"]`).first();
  await expect(webview).toBeVisible({ timeout: 30_000 });
  const box = await webview.boundingBox();
  if (!box) {
    throw new Error(`Missing bounding box for webview ${browserId}`);
  }
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(
      async () =>
        evaluateMain(`
          const { webContents } = process.mainModule.require("electron");
          const focused = webContents.getFocusedWebContents();
          return focused ? focused.getType() : null;
        `),
      { timeout: 10_000, message: "Expected native Electron focus inside embedded webview" },
    )
    .toBe("webview");
}

/**
 * Real-Electron verification for fast MRU workspace switching:
 * - Physical Ctrl+Tab quick tap-release and hold-cycle-release starting from an embedded <webview>.
 * - Physical Ctrl+Tab quick tap-release starting from a focused xterm terminal tab.
 */
export async function runWorkspaceSwitcherDesktopRegression({
  page,
  call,
  serverId,
  workspaceIds,
  targetUrl,
  evaluateMain,
}) {
  const [originalId, evictOneId, evictTwoId] = workspaceIds;

  // Establish explicit MRU order: original -> evictTwo -> evictOne.
  await switchToWorkspace(page, serverId, evictOneId);
  await switchToWorkspace(page, serverId, evictTwoId);
  await switchToWorkspace(page, serverId, originalId);

  // Open a real embedded browser tab in the active workspace, activate it, and wait for the guest document + preload.
  const opened = await call("browser_new_tab", { url: targetUrl });
  const browserId = opened.browserId;
  expect(browserId).toBeTruthy();
  const browserTab = page.getByTestId(`workspace-tab-browser_${browserId}`).first();
  await expect(browserTab).toBeVisible({ timeout: 30_000 });
  await browserTab.click();
  await call("browser_wait", { browserId, text: "Click target", timeoutMs: 15_000 });

  await focusGuestWebview(page, evaluateMain, browserId);

  // 1. Quick Ctrl+Tab tap-release from embedded <webview> flips straight to evictTwo without HUD.
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Control",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Control",
    modifiers: [],
  });
  await expect(page).toHaveURL(new RegExp(`/workspace/${evictTwoId}$`), { timeout: 15_000 });
  await expect(page.getByTestId("workspace-switcher-hud")).toHaveCount(0);

  // Return to original (MRU now: original -> evictTwo -> evictOne), refocus embedded <webview>,
  // hold Ctrl+Tab until HUD opens, step to evictOne, and release Control to commit.
  await switchToWorkspace(page, serverId, originalId);
  await focusGuestWebview(page, evaluateMain, browserId);

  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Control",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Tab",
    modifiers: ["control"],
  });

  const hud = page.getByTestId("workspace-switcher-hud");
  await expect(hud).toBeVisible({ timeout: 10_000 });
  await expect(hud.getByTestId("workspace-switcher-footer")).toContainText("Tab");
  await expect(hud.getByTestId(`workspace-switcher-row-${serverId}:${evictTwoId}`)).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Step once more with Tab while holding Control -> selects evictOne.
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await expect(hud.getByTestId(`workspace-switcher-row-${serverId}:${evictOneId}`)).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Release Control -> commits switch to evictOne.
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Control",
    modifiers: [],
  });
  await expect(hud).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/workspace/${evictOneId}$`), { timeout: 15_000 });

  // 2. Pending Escape inside embedded <webview> cancels before release without switching.
  await switchToWorkspace(page, serverId, originalId);
  await focusGuestWebview(page, evaluateMain, browserId);
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Control",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Escape",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Control",
    modifiers: [],
  });
  // Wait past the 110ms hold delay to confirm the pending session was cancelled and never opens.
  await page.waitForTimeout(180);
  await expect(page).toHaveURL(new RegExp(`/workspace/${originalId}$`), { timeout: 10_000 });
  await expect(page.getByTestId("workspace-switcher-hud")).toHaveCount(0);

  // 2b. Unrelated forwarded shortcut (Ctrl+Z outside editable) while holding Control must NOT
  // swallow Escape from the embedded guest page.
  await call("browser_evaluate", {
    browserId,
    function: `() => {
      window.__paseoGuestEscapeCount = 0;
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" || event.code === "Escape") {
          window.__paseoGuestEscapeCount += 1;
        }
      });
      return true;
    }`,
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Control",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Z",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Escape",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Control",
    modifiers: [],
  });
  await expect
    .poll(
      async () => {
        const evaluated = await call("browser_evaluate", {
          browserId,
          function: "() => window.__paseoGuestEscapeCount",
        });
        return JSON.parse(evaluated.resultJson);
      },
      {
        timeout: 5_000,
        message: "Expected Escape to reach the embedded page after unrelated Ctrl+Z",
      },
    )
    .toBe(1);

  // 3. Open a real terminal tab in evictOne, focus xterm, and verify physical Ctrl+Tab switches to original.
  await switchToWorkspace(page, serverId, evictOneId);
  const newTabButton = page
    .getByTestId("workspace-new-tab-button")
    .filter({ visible: true })
    .first();
  await expect(newTabButton).toBeVisible({ timeout: 15_000 });
  await newTabButton.click();
  const newTerminalItem = page
    .getByTestId("workspace-new-tab-menu-terminal")
    .filter({ visible: true })
    .first();
  await expect(newTerminalItem).toBeVisible({ timeout: 15_000 });
  await newTerminalItem.click();

  const terminalTextarea = page.locator(".xterm-helper-textarea").first();
  await expect(terminalTextarea).toBeAttached({ timeout: 30_000 });
  await terminalTextarea.focus();

  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Control",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyDown",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Tab",
    modifiers: ["control"],
  });
  await sendNativeElectronKey(evaluateMain, {
    type: "keyUp",
    keyCode: "Control",
    modifiers: [],
  });
  await expect(page).toHaveURL(new RegExp(`/workspace/${originalId}$`), { timeout: 15_000 });
  await expect(page.getByTestId("workspace-switcher-hud")).toHaveCount(0);

  await call("browser_close_tab", { browserId }).catch(() => {});

  return {
    verifiedWebviewTapSwitch: true,
    verifiedWebviewHoldCycleCommit: true,
    verifiedWebviewPendingEscapeCancel: true,
    verifiedTerminalCtrlTabSwitch: true,
  };
}
