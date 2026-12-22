import { expect, test, waitForHydration, type Locator, type Page } from "./fixtures";

const desktopName =
  "Paseo desktop app with coding agents, a conversation, and a code diff open side by side";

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

test("opens on the finished demo for visitors who ask for reduced motion", async ({ page }) => {
  await openHomepage(page);
  const mockup = page.getByRole("img", { name: desktopName, exact: true });
  const lastReply = "All three are launched. Paseo will notify me when each one finishes.";
  await expect(mockup.getByText(lastReply, { exact: true })).toBeVisible();
});
