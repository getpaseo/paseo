import { expect, test, waitForHydration, type Locator, type Page } from "./fixtures";

const desktopName =
  "Paseo desktop app with coding agents, a conversation, and a code diff open side by side";

/** Each hero pill and one thing only its finished scene draws. */
const HERO_SCENES = [
  { pill: "Orchestration", shows: "Pi · GLM-5.2" },
  { pill: "Remote", shows: "Tailscale" },
  { pill: "Code review", shows: "Feedback sent to Codex" },
  { pill: "Pull requests", shows: "https://github.com/getpaseo/paseo/pull/3981" },
  { pill: "Plugins", shows: "app-tests (macos)" },
];

async function openHomepage(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await waitForHydration(page);
}

async function selectHeroScene(page: Page, pill: string, expectedText: string) {
  const button = page.getByRole("button", { name: pill, exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  const mockup = page.getByRole("img", { name: desktopName, exact: true });
  await expect(mockup.getByText(expectedText, { exact: true }).first()).toBeVisible();
}

test("switches between hero scenes via the scene pills", async ({ page }) => {
  await openHomepage(page);
  await expect(page.getByRole("button", { name: "Orchestration", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // Last to first, so the opening scene is also reached by a click.
  for (const scene of HERO_SCENES.toReversed()) {
    await selectHeroScene(page, scene.pill, scene.shows);
  }
});

async function translateDemoText(mockup: Locator, label: string, translation: string) {
  // A translator replaces text nodes, including short-lived placeholders added during playback.
  return mockup.evaluateHandle(
    (root, replacement) => {
      const result = { count: 0 };
      function translate() {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode as Text;
          if (text.data !== replacement.label) continue;
          const font = document.createElement("font");
          font.textContent = replacement.translation;
          text.replaceWith(font);
          result.count++;
          break;
        }
      }
      new MutationObserver(translate).observe(root, { childList: true, subtree: true });
      translate();
      return result;
    },
    { label, translation },
  );
}

test("switches to Pull requests after browser translation replaces the Commit label", async ({
  page,
}) => {
  await openHomepage(page);
  const mockup = page.getByRole("img", { name: desktopName, exact: true });
  await translateDemoText(mockup, "Commit", "提交");
  await expect(mockup.getByText("提交", { exact: true })).toBeVisible();
  await selectHeroScene(page, "Pull requests", "Merge PR");
});

const composerPlaceholder = "Message the agent, tag @files, or use /commands and /skills";

// Verify the first result after typing. Later frames can take much longer on slow browsers.
for (const { scene, placeholder, shows } of [
  {
    scene: "Orchestration",
    placeholder: composerPlaceholder,
    shows: "gh issue list --label ready",
  },
  { scene: "Plugins", placeholder: composerPlaceholder, shows: "paseo-plugin/SKILL.md" },
  { scene: "Code review", placeholder: "Leave a comment", shows: "Feedback sent to Codex" },
]) {
  test(`keeps the ${scene} demo playing after browser translation`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await waitForHydration(page);
    const mockup = page.getByRole("img", { name: desktopName, exact: true });

    if (scene !== "Orchestration") {
      await page.getByRole("button", { name: scene, exact: true }).click();
    }

    const translated = await translateDemoText(mockup, placeholder, "输入消息");

    if (scene === "Orchestration") await mockup.scrollIntoViewIfNeeded();
    await expect(mockup.getByText(shows, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    expect((await translated.jsonValue()).count).toBeGreaterThan(0);
  });
}
