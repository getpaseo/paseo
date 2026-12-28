import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { expect } from "@playwright/test";

export function accountFixture(requestCookie) {
  return `<!doctype html><meta charset=utf-8><title>Account fixture</title>
    <style>body{font:20px system-ui;margin:3rem;color:#17334e}h1{font-size:38px}button,a{font:inherit;padding:8px}</style>
    <p>Account fixture</p><h1 id="account"></h1><button>Alice</button> <button>Bob</button>
    <p><a href="/profile-account?link" target="_blank" rel="noopener">Open in another tab</a></p>
    <script>const account = document.querySelector("#account");
    const show = () => (account.textContent = localStorage.getItem("account") || "Signed out");
    window.firstCookie = ${JSON.stringify(requestCookie).replaceAll("<", "\\u003c")};
    for (const button of document.querySelectorAll("button")) button.onclick = () => {
      const name = button.textContent; document.cookie = "account=" + name + "; Path=/; Max-Age=86400; SameSite=Lax";
      localStorage.setItem("account", name); show();
    }; show();</script>`;
}

// The first document is held until browser_new_tab has returned and listed the tab.
async function checkDelayedRegistration(tool) {
  const before = new Set((await tool("browser_list_tabs", {})).tabs.map((tab) => tab.browserId));
  let requestAt, responseAt, release;
  const held = new Promise((resolve) => (release = resolve));
  const server = createServer((request, response) => {
    if (request.url !== "/slow") {
      response.writeHead(404).end();
      return;
    }
    requestAt = Date.now();
    void (async () => {
      await held;
      responseAt = Date.now();
      response
        .writeHead(200, { "Content-Type": "text/html" })
        .end("<title>Slow fixture</title><p>Slow page loaded</p>");
    })();
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const url = `http://127.0.0.1:${server.address().port}/slow`;
  const newIds = async () =>
    (await tool("browser_list_tabs", {})).tabs
      .map((tab) => tab.browserId)
      .filter((id) => !before.has(id));
  const start = Date.now();
  try {
    const { browserId } = await tool("browser_new_tab", { url });
    const returnedAt = Date.now();
    const pending = await newIds();
    expect(pending).toEqual([browserId]);
    expect(responseAt).toBeUndefined();
    release();
    await tool("browser_wait", { browserId, text: "Slow page loaded", timeoutMs: 15000 });
    const loaded = await newIds();
    expect(loaded).toEqual([browserId]);
    return {
      browserId,
      requestedMs: requestAt - start,
      returnedMs: returnedAt - start,
      respondedMs: responseAt - start,
      pending,
      loaded,
    };
  } finally {
    release();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function runProfileJourney({
  page,
  inspect,
  openWorkspace,
  artifactDir,
  url,
  workspaceIds,
  serverId,
  tool,
  restart,
}) {
  const picker = () => page.locator('[data-testid="browser-profile-picker"]:visible');
  const address = () => page.getByRole("textbox", { name: "Browser URL" });
  const tab = (id) => page.getByTestId(`workspace-tab-browser_${id}`);
  const focus = async (id) => {
    await tab(id).click();
    await expect(page.getByTestId(`browser-webview-clip-${id}`)).toBeVisible();
  };
  const active = () => page.locator('[data-paseo-browser-surface][aria-hidden="false"] webview');
  const activeId = () => active().getAttribute("data-paseo-browser-id");
  const webview = (id) => page.locator(`webview[data-paseo-browser-id="${id}"]`);
  const guest = (id, expression) =>
    webview(id).evaluate((view, code) => view.executeJavaScript(code, true), expression);
  const evidence = { before: [], after: [] };
  const save = () =>
    fs.writeFileSync(path.join(artifactDir, "profiles.json"), JSON.stringify(evidence, null, 2));
  const screenshot = async (name) => {
    const frames = "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))";
    await page.evaluate(frames);
    await active()
      .evaluate((view, code) => view.executeJavaScript(code, true), frames)
      .catch(() => undefined);
    const png = await inspect(
      "return win.capturePage().then(image => image.toPNG().toString('base64'));",
    );
    fs.writeFileSync(path.join(artifactDir, `${name}.png`), Buffer.from(png, "base64"));
  };

  async function blank() {
    const launcher = page.locator('[data-testid="workspace-new-tab-browser"]:visible').first();
    if (await launcher.isVisible()) await launcher.click();
    else {
      await page.locator('[data-testid="workspace-new-tab-button"]:visible').first().click();
      await page.getByTestId("workspace-new-tab-menu-browser").click();
    }
    await expect(picker()).toBeVisible({ timeout: 15000 });
    await expect(address()).toHaveValue("");
    expect(await active().evaluate((view) => view.getURL())).toBe("about:blank");
    return activeId();
  }

  async function createInline(name, color, { captureAs } = {}) {
    await picker().click();
    const createTrigger = page.getByTestId("browser-profile-create-trigger");
    await expect(createTrigger).toBeInViewport();
    await createTrigger.click();
    const input = page.getByTestId("browser-create-profile-input");
    await expect(input).toBeInViewport();
    await input.fill(name);
    if (color) {
      await page.getByTestId(`workspace-label-swatch-${color}`).click();
    }
    if (captureAs) {
      await page.waitForTimeout(220);
      await screenshot(captureAs);
    }
    await page.getByTestId("browser-create-profile-submit").click();
    await expect(picker()).toHaveAttribute("aria-label", `Browser profile: ${name}`);
  }

  async function choose(slug, name, { captureAs } = {}) {
    await picker().click();
    const option = page.getByTestId(`browser-profile-option-${slug}`);
    await expect(option).toBeInViewport();
    if (captureAs) {
      await page.waitForTimeout(220);
      await screenshot(captureAs);
    }
    await option.click();
    await expect(picker()).toHaveAttribute("aria-label", `Browser profile: ${name}`);
  }

  async function go(destination) {
    await address().fill(destination);
    await address().press("Enter");
  }

  // A page can report a navigation at any moment, including while a URL is being typed.
  // Enter must still open what the URL bar shows.
  async function goAcrossHistoryUpdate(id, { from, to }) {
    const view = webview(id);
    const location = () => guest(id, "location.href").catch(() => undefined);
    await expect.poll(location, { timeout: 15000 }).toBe(from);
    await address().fill(to);
    await view.evaluate((element) => {
      delete element.dataset.historyUpdated;
      const record = () => (element.dataset.historyUpdated = "true");
      element.addEventListener("did-navigate-in-page", record, { once: true });
    });
    await guest(id, "history.replaceState(null, '', location.href)");
    await expect(view).toHaveAttribute("data-history-updated", "true");
    await expect(address()).toHaveValue(to);
    await address().press("Enter");
    await expect.poll(location, { timeout: 15000 }).toBe(to);
  }

  async function waitForAccount(id, expected) {
    await expect
      .poll(
        () => guest(id, "document.querySelector('#account')?.textContent").catch(() => undefined),
        { timeout: 15000 },
      )
      .toBe(expected);
  }

  async function verify(id, profileName, account, stage) {
    await focus(id);
    await expect(picker()).toHaveAttribute("aria-label", `Browser profile: ${profileName}`);
    await waitForAccount(id, account);
    const values = await guest(
      id,
      "({ account: document.querySelector('#account')?.textContent, cookie: document.cookie, storage: localStorage.getItem('account'), url: location.href, firstCookie: window.firstCookie })",
    );
    expect(values).toMatchObject({
      account,
      cookie: `account=${account}`,
      storage: account,
      url,
      firstCookie: stage === "after" ? `account=${account}` : "",
    });
    const name = `${stage}-${account.toLowerCase()}`;
    await screenshot(name);
    evidence[stage].push({ id, profileName, ...values, screenshot: `${name}.png` });
    save();
  }

  const workspace = (i) => openWorkspace(page, `${serverId}:${workspaceIds[i]}`);

  try {
    await workspace(0);
    const alice = await blank();
    await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Default");
    await picker().click();
    await expect(page.getByTestId("browser-profile-option-default")).toBeInViewport();
    await page.waitForTimeout(220);
    await screenshot("pristine-menu");

    // Reject reserved name inline in the flyout.
    await page.getByTestId("browser-profile-create-trigger").click();
    const reservedInput = page.getByTestId("browser-create-profile-input");
    await expect(reservedInput).toBeInViewport();
    await reservedInput.fill("Default");
    await page.getByTestId("browser-create-profile-submit").click();
    await expect(page.getByTestId("browser-create-profile-error")).toHaveText(
      "This name is reserved",
    );
    await page.keyboard.press("Escape");

    // Create Work (emerald) and sign in as Alice.
    await createInline("Work", "emerald");
    await goAcrossHistoryUpdate(alice, { from: "about:blank", to: url });
    await goAcrossHistoryUpdate(alice, { from: url, to: `${url}?typed` });
    // The URL bar still follows the page to a new URL.
    await guest(alice, "history.pushState(null, '', '?moved')");
    await expect(address()).toHaveValue(`${url}?moved`);
    await go(url);
    await waitForAccount(alice, "Signed out");
    await guest(alice, "document.querySelector('button').click()");

    // Create Customer (orange) and sign in as Bob.
    const bob = await blank();
    await createInline("Customer", "orange", { captureAs: "create-flyout" });
    await go(url);
    await waitForAccount(bob, "Signed out");
    await guest(bob, "document.querySelectorAll('button')[1].click()");

    await verify(alice, "Work", "Alice", "before");
    await picker().hover();
    await page.waitForTimeout(220);
    await screenshot("hover-tooltip");
    await page.mouse.move(10, 10);
    await page.waitForTimeout(220);
    await verify(bob, "Customer", "Bob", "before");

    // Switching profile on an already-loaded tab reloads the URL in the chosen profile.
    await focus(alice);
    await choose("customer", "Customer", { captureAs: "picker-populated" });
    await waitForAccount(alice, "Bob");
    expect(await guest(alice, "window.firstCookie")).toBe("account=Bob");
    await choose("work", "Work");
    await waitForAccount(alice, "Alice");
    expect(await guest(alice, "window.firstCookie")).toBe("account=Alice");

    // target="_blank" link in Alice's tab inherits Work profile.
    await guest(alice, "document.querySelector('a').click()");
    await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Work");
    const linkedId = await activeId();
    await waitForAccount(linkedId, "Alice");
    expect(await guest(linkedId, "window.firstCookie")).toBe("account=Alice");

    evidence.delayedRegistration = await checkDelayedRegistration(tool);
    save();

    // Blank tab keeps chosen profile across restart.
    const untouched = await blank();
    await choose("work", "Work");

    const firstPid = await inspect("return process.pid;");
    page = await restart();
    const secondPid = await inspect("return process.pid;");
    expect(secondPid).not.toBe(firstPid);
    evidence.processes = [firstPid, secondPid];

    await workspace(0);
    await verify(alice, "Work", "Alice", "after");
    await verify(bob, "Customer", "Bob", "after");
    await focus(untouched);
    await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Work");

    // Manage profiles in Settings > Chat & panes: edit Work, clear Customer, remove Customer.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .locator('[data-testid="settings-sidebar"]:visible')
      .getByRole("button", { name: "Chat & panes", exact: true })
      .click();
    const defaultRow = page.getByTestId("settings-browser-profile-row-default");
    await expect(defaultRow).toBeVisible();
    await defaultRow.scrollIntoViewIfNeeded();
    await page.getByTestId("settings-browser-profile-add").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("settings-browser-profile-menu-default")).toHaveCount(0);
    await page.waitForTimeout(220);
    await screenshot("settings-profiles");

    // Edit Work -> Work renamed (preserving Alice's cookies).
    await page.getByTestId("settings-browser-profile-menu-work").click();
    const renameAction = page.getByTestId("settings-browser-profile-rename-work");
    await expect(renameAction).toBeInViewport();
    await page.waitForTimeout(220);
    await screenshot("settings-kebab-menu");
    await renameAction.click();
    const renameInput = page.getByTestId("settings-browser-profile-name-input");
    await expect(renameInput).toBeInViewport();
    await page.waitForTimeout(220);
    await screenshot("settings-rename-modal");
    await renameInput.fill("Work renamed");
    await page.getByTestId("settings-browser-profile-modal-submit").click();
    await expect(page.getByTestId("settings-browser-profile-row-work")).toContainText(
      "Work renamed",
    );

    // Clear Customer only -> Alice remains signed in.
    await inspect(`const {dialog} = process.mainModule.require('electron'); const show = dialog.showMessageBox; dialog.showMessageBox = async (owner, options) => {
      dialog.showMessageBox = show;
      return { response: options.buttons.indexOf('Clear data'), checkboxChecked: false };
    }; return true;`);
    await page.getByTestId("settings-browser-profile-menu-customer").click();
    const clearAction = page.getByTestId("settings-browser-profile-clear-customer");
    await expect(clearAction).toBeInViewport();
    await clearAction.click();
    await expect(page.getByText("Browser data cleared", { exact: true })).toBeVisible();

    // Remove Customer -> closes its tabs and removes its partition directory from disk.
    await inspect(`const {dialog} = process.mainModule.require('electron'); const show = dialog.showMessageBox; dialog.showMessageBox = async (owner, options) => {
      dialog.showMessageBox = show;
      return { response: options.buttons.indexOf('Remove'), checkboxChecked: false };
    }; return true;`);
    await page.getByTestId("settings-browser-profile-menu-customer").click();
    const removeAction = page.getByTestId("settings-browser-profile-remove-customer");
    await expect(removeAction).toBeInViewport();
    await removeAction.click();
    await expect(page.getByTestId("settings-browser-profile-row-customer")).toHaveCount(0);
    const customerDirExists = await inspect(
      `const fs = process.mainModule.require('node:fs'); const path = process.mainModule.require('node:path'); const { app } = process.mainModule.require('electron'); return fs.existsSync(path.join(app.getPath('userData'), 'Partitions', 'paseo-profile-customer'));`,
    );
    expect(customerDirExists).toBe(false);

    // Back in workspace: Alice's tab still shows updated name and stays signed in.
    await page.getByTestId("settings-back-to-workspace").click();
    await focus(alice);
    await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Work renamed");
    expect(
      await guest(alice, "({cookie: document.cookie, storage: localStorage.getItem('account')})"),
    ).toEqual({ cookie: "account=Alice", storage: "Alice" });
    await expect(tab(bob)).toHaveCount(0);

    save();
    return evidence;
  } catch (error) {
    await screenshot("profile-failure").catch(() => undefined);
    fs.writeFileSync(
      path.join(artifactDir, "profile-failure.txt"),
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
    );
    throw error;
  }
}
