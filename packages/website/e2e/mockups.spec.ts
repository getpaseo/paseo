import { expect, test, waitForHydration, type Page } from "./fixtures";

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

const composerPlaceholder = "Message the agent, tag @files, or use /commands and /skills";

for (const { pill: scene, shows } of HERO_SCENES) {
  if (scene !== "Orchestration" && scene !== "Plugins" && scene !== "Code review") continue;
  const placeholder = scene === "Code review" ? "Leave a comment" : composerPlaceholder;

  test(`keeps the ${scene} demo playing after browser translation`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await waitForHydration(page);
    const mockup = page.getByRole("img", { name: desktopName, exact: true });

    if (scene !== "Orchestration") {
      await page.getByRole("button", { name: scene, exact: true }).click();
    }

    // A translator replaces text nodes, including short-lived placeholders added during playback.
    const translated = await mockup.evaluateHandle((root, label) => {
      const result = { count: 0 };
      function translate() {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const text = walker.currentNode as Text;
          if (text.data !== label) continue;
          const font = document.createElement("font");
          font.textContent = "输入消息";
          text.replaceWith(font);
          result.count++;
          break;
        }
      }
      new MutationObserver(translate).observe(root, { childList: true, subtree: true });
      translate();
      return result;
    }, placeholder);

    if (scene === "Orchestration") await mockup.scrollIntoViewIfNeeded();
    await expect(mockup.getByText(shows, { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    expect((await translated.jsonValue()).count).toBeGreaterThan(0);
  });
}
