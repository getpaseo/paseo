import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";

const timeoutMs = 30_000;

export const NEW_TAB_SOURCE_PATH = "/new-tab-source";
export const NEW_TAB_CHILD_PATH = "/new-tab-child";
export const NEW_TAB_TRAILING_PATH = "/new-tab-trailing";

export function renderNewTabPlacementFixture(pathname) {
  if (pathname === NEW_TAB_SOURCE_PATH) {
    return `<!doctype html><meta charset=utf-8><title>Source Browser</title>
      <style>body{font:20px system-ui;margin:3rem;color:#17334e}h1{font-size:34px}a{font:inherit;padding:8px 12px;display:inline-block;border:1px solid #17334e;border-radius:6px}</style>
      <h1>Source Browser</h1>
      <p><a id="open-child" href="${NEW_TAB_CHILD_PATH}" target="_blank" rel="noopener">Open child page</a></p>`;
  }
  if (pathname === NEW_TAB_CHILD_PATH) {
    return `<!doctype html><meta charset=utf-8><title>Child Browser</title>
      <style>body{font:20px system-ui;margin:3rem;color:#0f5132}h1{font-size:34px}</style>
      <h1>Child Browser</h1>
      <p>Opened from Source Browser via target="_blank".</p>`;
  }
  if (pathname === NEW_TAB_TRAILING_PATH) {
    return `<!doctype html><meta charset=utf-8><title>Trailing Browser</title>
      <style>body{font:20px system-ui;margin:3rem;color:#6c3d0f}h1{font-size:34px}</style>
      <h1>Trailing Browser</h1>
      <p>Trailing tab to verify adjacent insertion.</p>`;
  }
  return null;
}

export async function runBrowserNewTabPlacementRegression({
  page,
  call,
  evaluateMain,
  serverId,
  workspaceId,
  targetUrl,
  artifactDir,
}) {
  const workspaceKey = `${serverId}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-row-${workspaceKey}`).click({ timeout: timeoutMs });
  const deck = page.getByTestId(`workspace-deck-entry-${workspaceKey}`);
  await deck.waitFor({ state: "visible", timeout: timeoutMs });

  const tab = (id) => deck.getByTestId(`workspace-tab-browser_${id}`);
  const activeWebview = () =>
    page.locator('[data-paseo-browser-surface][aria-hidden="false"] webview');
  const activeBrowserId = () => activeWebview().getAttribute("data-paseo-browser-id");
  const guest = (id, expression) =>
    page
      .locator(`webview[data-paseo-browser-id="${id}"]`)
      .evaluate((view, code) => view.executeJavaScript(code, true), expression);

  const capture = async (name) => {
    if (!artifactDir) return;
    const frames = "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))";
    await page.evaluate(frames);
    await activeWebview()
      .evaluate((view, code) => view.executeJavaScript(code, true), frames)
      .catch(() => undefined);
    const png = await evaluateMain(
      "return win.capturePage().then((image) => image.toPNG().toString('base64'));",
    );
    fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(png, "base64"));
  };

  const createdIds = [];
  let childId = null;

  try {
    const sourceUrl = new URL(NEW_TAB_SOURCE_PATH, targetUrl).toString();
    const trailingUrl = new URL(NEW_TAB_TRAILING_PATH, targetUrl).toString();

    const source = await call("browser_new_tab", { url: sourceUrl });
    createdIds.push(source.browserId);
    await call("browser_wait", {
      browserId: source.browserId,
      text: "Open child page",
      timeoutMs,
    });

    const trailing = await call("browser_new_tab", { url: trailingUrl });
    createdIds.push(trailing.browserId);
    await call("browser_wait", {
      browserId: trailing.browserId,
      text: "Trailing tab to verify adjacent insertion.",
      timeoutMs,
    });

    // Focus the source browser tab so the strip is [..., source, trailing].
    await tab(source.browserId).click({ timeout: timeoutMs });
    await expect(tab(source.browserId)).toHaveAttribute("aria-selected", "true", {
      timeout: timeoutMs,
    });
    await expect(page.getByTestId(`browser-webview-clip-${source.browserId}`)).toBeVisible({
      timeout: timeoutMs,
    });
    await capture("new-tab-01-before-click");

    const knownIds = new Set([source.browserId, trailing.browserId]);
    await guest(source.browserId, "document.querySelector('#open-child').click()");

    await expect
      .poll(
        async () => {
          const current = await activeBrowserId();
          return current && !knownIds.has(current) ? current : null;
        },
        { timeout: timeoutMs },
      )
      .not.toBeNull();

    childId = await activeBrowserId();
    createdIds.push(childId);

    await expect
      .poll(() => guest(childId, "document.title").catch(() => ""), { timeout: timeoutMs })
      .toBe("Child Browser");

    const tabOrderAfterOpen = await deck
      .locator('[data-testid^="workspace-tab-browser_"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));

    await capture("new-tab-02-after-open");

    expect(tabOrderAfterOpen).toEqual([
      `workspace-tab-browser_${source.browserId}`,
      `workspace-tab-browser_${childId}`,
      `workspace-tab-browser_${trailing.browserId}`,
    ]);
    await expect(tab(childId)).toHaveAttribute("aria-selected", "true", { timeout: timeoutMs });

    // Close the child tab and verify focus returns to the source browser tab, not the trailing tab.
    await tab(childId).hover();
    await deck.getByTestId(`workspace-browser-close-${childId}`).click({ timeout: timeoutMs });
    await expect(tab(childId)).toHaveCount(0, { timeout: timeoutMs });

    await capture("new-tab-03-after-close");

    await expect(tab(source.browserId)).toHaveAttribute("aria-selected", "true", {
      timeout: timeoutMs,
    });
    expect(await activeBrowserId()).toBe(source.browserId);

    return {
      sourceBrowserId: source.browserId,
      childBrowserId: childId,
      trailingBrowserId: trailing.browserId,
      tabOrderAfterOpen,
      focusedBrowserIdAfterClose: await activeBrowserId(),
    };
  } finally {
    for (const browserId of createdIds) {
      await call("browser_close_tab", { browserId }).catch(() => undefined);
    }
  }
}
