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
