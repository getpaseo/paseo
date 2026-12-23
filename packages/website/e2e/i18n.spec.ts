import { expect, test, type Page } from "./fixtures";

function languageButton(page: Page) {
  return page.getByRole("button", { name: /^(Language|语言)/ }).first();
}

async function chooseLanguage(page: Page, language: string) {
  await languageButton(page).click();
  await page.getByRole("menuitemradio", { name: language }).click();
}

async function withRequestsHeld(
  page: Page,
  pattern: string,
  run: (release: () => void) => Promise<void>,
) {
  let releaseRequests!: () => void;
  const requestsReleased = new Promise<void>((resolve) => {
    releaseRequests = resolve;
  });
  await page.route(pattern, async (route) => {
    await requestsReleased;
    await route.continue();
  });
  try {
    await run(releaseRequests);
  } finally {
    releaseRequests();
    await page.unrouteAll({ behavior: "wait" });
  }
}

function describeAlternates(links: Element[]): string[] {
  return links.map((link) => `${link.getAttribute("hreflang")} ${link.getAttribute("href")}`);
}

test.describe("server-rendered Chinese pages", () => {
  test.use({ javaScriptEnabled: false });

  test("render in Chinese with matching language metadata before any script runs", async ({
    page,
  }) => {
    await page.goto("/zh-CN/docs/cli");

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveTitle("CLI 指南 - Paseo 文档");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/CLI 指南$/);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://paseo.sh/zh-CN/docs/cli",
    );
    const alternates = await page
      .locator('link[rel="alternate"][hreflang]')
      .evaluateAll(describeAlternates);
    expect(alternates).toEqual([
      "en https://paseo.sh/docs/cli",
      "zh-CN https://paseo.sh/zh-CN/docs/cli",
      "x-default https://paseo.sh/docs/cli",
    ]);
    await expect(page.locator('meta[property="og:locale"]')).toHaveAttribute("content", "zh_CN");
  });

  test("keep English pages at their unprefixed URLs", async ({ page }) => {
    await page.goto("/docs/cli");

    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/The CLI$/);
  });

  test("land translated anchors on the English section ids", async ({ page }) => {
    await page.goto("/zh-CN/docs/cli#context-and-targets");

    await expect(page.locator("#context-and-targets")).toHaveText(/上下文与目标/);
    await expect(page.locator("main")).not.toContainText("{#");
  });

  test("show the app's Chinese labels in the homepage mockup", async ({ page }) => {
    await page.goto("/zh-CN");

    const mockup = page.getByRole("img", {
      name: "Paseo 桌面应用，并排打开了编程 Agent、一段对话和一份代码 diff",
    });
    await expect(mockup).toContainText("工作区");
    await expect(mockup).toContainText("待查看");
    await expect(mockup).toContainText("给 Agent 发消息");
    await expect(mockup).not.toContainText("Ready to review");

    await expect(page.getByRole("img", { name: "Paseo 工作区抽屉" })).toContainText("等待输入");
    const chat = page.getByRole("img", { name: "Paseo Agent 对话" });
    const commands = chat.getByText("Shell", { exact: true });
    await expect(commands.first()).toBeAttached();
    await expect(chat).toContainText(`运行了 ${await commands.count()} 条命令`);
    await expect(page.getByRole("img", { name: "Paseo diff 视图" })).toContainText("所有更改");
  });

  test("keep no space after full-width punctuation in the homepage subtitle", async ({ page }) => {
    await page.goto("/zh-CN");

    await expect(page.getByText(/^同时运行多个编程 Agent/)).toHaveText(
      "同时运行多个编程 Agent，在任何机器上。在桌前，也在手机上。",
    );
  });
});

test("switches language on the same page, keeping the query and then every link", async ({
  page,
}) => {
  await page.goto("/plugins/all?q=dark");
  await chooseLanguage(page, "简体中文");

  await expect(page).toHaveURL(/\/zh-CN\/plugins\/all\?q=dark$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("searchbox", { name: "搜索插件" })).toHaveValue("dark");

  await page.getByRole("link", { name: "文档", exact: true }).first().click();
  await expect(page).toHaveURL(/\/zh-CN\/docs$/);

  await chooseLanguage(page, "English");
  await expect(page).toHaveURL(/\/docs$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

async function openHubDoc(page: Page, prefix: string, slug: string, heading: string) {
  await page.goto(`${prefix}/docs/hub/${slug}`);
  await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
}

async function expectHubDocRedirect(
  page: Page,
  prefix: string,
  legacySlug: string,
  slug: string,
  heading: string,
) {
  await page.goto(`${prefix}/docs/hub/${legacySlug}`);
  await expect(page).toHaveURL(`${prefix}/docs/hub/${slug}`);
  await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
}

for (const { locale, prefix, linear, linearApp, webhooks, triggers, reference } of [
  {
    locale: "English",
    prefix: "",
    linear: "Linear triggers",
    linearApp: "Linear for Hub",
    webhooks: "Inbound webhooks",
    triggers: "Triggers",
    reference: "Trigger YAML reference",
  },
  {
    locale: "Simplified Chinese",
    prefix: "/zh-CN",
    linear: "Linear 触发器",
    linearApp: "为 Hub 配置 Linear",
    webhooks: "入站 webhook",
    triggers: "触发器",
    reference: "触发器 YAML 参考",
  },
]) {
  test(`opens ${locale} Hub guides and redirects legacy bookmarks`, async ({ page }) => {
    await test.step("opens direct links to the new guides", async () => {
      await openHubDoc(page, prefix, "triggers/linear", linear);
      await openHubDoc(page, prefix, "self-hosting/linear-app", linearApp);
      await openHubDoc(page, prefix, "triggers/webhooks", webhooks);
    });

    await test.step("redirects legacy guides within the same language", async () => {
      await expectHubDocRedirect(page, prefix, "workflows", "triggers", triggers);
      await expectHubDocRedirect(
        page,
        prefix,
        "configuration/hub-yml",
        "configuration/reference",
        reference,
      );
    });
  });
}

test("shows the language as an abbreviation and lists every language by name", async ({ page }) => {
  await page.goto("/docs/cli#context-and-targets");
  const button = languageButton(page);
  await expect(button).toHaveText("EN");
  await expect(button).toHaveAccessibleName("Language: English");

  await button.click();
  await expect(page.getByRole("menuitemradio", { name: "English" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const chinese = page.getByRole("menuitemradio", { name: /简体中文/ });
  await expect(chinese).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
  await expect(chinese).toHaveAttribute("href", "/zh-CN/docs/cli#context-and-targets");

  await page.mouse.click(5, 400);
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("switches language from the keyboard", async ({ page }) => {
  await page.goto("/");
  await expect(languageButton(page)).toBeEnabled();
  await languageButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "English" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(languageButton(page)).toHaveAttribute("aria-expanded", "false");
  await expect(languageButton(page)).toBeFocused();
  // The menu leaves after a 150ms fade. Headless WebKit on a busy CI runner paints a few frames a
  // second, so the fade can take several seconds of wall-clock time.
  await expect(page.getByRole("menu")).toHaveCount(0, { timeout: 20_000 });

  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: "English" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitemradio", { name: /简体中文/ })).toBeFocused();

  // A slow plugin count must not delay the new language or lose keyboard focus.
  await withRequestsHeld(page, "**/_serverFn/**", async () => {
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/zh-CN$/);
    await expect(languageButton(page)).toHaveText("ZH");
    await expect(languageButton(page)).toBeFocused();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  function openNavigationMenu(page: Page) {
    return page.getByRole("button", { name: /^(Open navigation menu|打开导航菜单)$/ }).tap();
  }

  // Marketing pages keep the language selector in the navigation menu, where its row names the
  // current language in full.
  const menuCases = [
    { from: "/", choose: "简体中文", to: "/zh-CN" },
    { from: "/zh-CN", choose: "English", to: "/" },
  ];
  for (const { from, choose, to } of menuCases) {
    test(`switches from ${from} to ${to} with taps`, async ({ page, baseURL }) => {
      await page.goto(from);
      await openNavigationMenu(page);
      await languageButton(page).tap();
      await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
      await page.getByRole("menuitemradio", { name: choose }).tap();

      await expect(page).toHaveURL(new URL(to, baseURL).href);
      await openNavigationMenu(page);
      await expect(languageButton(page)).toContainText(choose);
    });
  }

  // The docs header shows the language pill directly.
  test("switches from /docs/cli to /zh-CN/docs/cli with taps", async ({ page, baseURL }) => {
    await page.goto("/docs/cli");
    await languageButton(page).tap();
    await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
    await page.getByRole("menuitemradio", { name: "简体中文" }).tap();

    await expect(page).toHaveURL(new URL("/zh-CN/docs/cli", baseURL).href);
    await expect(languageButton(page)).toHaveText("ZH");
  });
});

test("finds plugins by their Chinese and English listing text", async ({ page }) => {
  await page.goto(`/zh-CN/plugins/all?q=${encodeURIComponent("深色")}`);
  await expect(page.getByRole("link", { name: /Dracula/ })).toBeVisible();

  await page.goto(`/zh-CN/plugins/all?q=${encodeURIComponent("传令官")}`);
  await expect(page.getByRole("link", { name: /传令官/ })).toBeVisible();

  await page.goto("/zh-CN/plugins/all?q=herald");
  await expect(page.getByRole("link", { name: /传令官/ })).toBeVisible();
});

test("shows a translated plugin overview, or the English one under a notice", async ({ page }) => {
  await page.goto("/zh-CN/plugins/omercnet/dracula");
  await expect(page.getByRole("heading", { name: "行为" })).toBeVisible();
  await expect(page.getByRole("note")).toHaveCount(0);

  await page.goto("/zh-CN/plugins/gpambrozio/herald");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("传令官");
  await expect(page.getByRole("note")).toHaveText(
    "该插件的概览尚未翻译为你的语言，因此以英文显示。",
  );
  await expect(page.getByRole("heading", { name: "Behavior" })).toBeVisible();
});

test("shows the changelog in Chinese", async ({ page }) => {
  await page.goto("/zh-CN/changelog");

  await expect(page.getByRole("heading", { name: "新增" }).first()).toBeVisible();
  await expect(page.getByRole("note")).toHaveCount(0);
});

test("waits for scripts before enabling the language menu", async ({ page }) => {
  await withRequestsHeld(page, "**/*.js", async (releaseScripts) => {
    await page.goto("/docs/cli#context-and-targets", { waitUntil: "commit" });
    await expect(languageButton(page)).toBeVisible();
    await expect(languageButton(page)).toBeDisabled();

    releaseScripts();
    await languageButton(page).click();
    await expect(page.getByRole("menuitemradio", { name: "English" })).toBeVisible();
  });
});
