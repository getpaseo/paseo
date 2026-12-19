import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

async function readFileLinkTooltip(page: Page): Promise<void> {
  const link = page.getByRole("link", { name: "the guide", exact: true });
  await link.hover();
  await expect(page.getByRole("tooltip")).toContainText("guide.md");
}

async function expectLinkTooltipOnHover(
  page: Page,
  linkName: string,
  expectedText: string[],
): Promise<void> {
  const link = page.getByRole("link", { name: linkName, exact: true });
  await expect(link).not.toHaveAttribute("title");
  await link.hover();
  const tooltip = page.getByRole("tooltip");
  for (const text of expectedText) {
    await expect(tooltip).toContainText(text);
  }
}

async function tabToLink(page: Page, linkName: string): Promise<void> {
  const link = page.getByRole("link", { name: linkName, exact: true });
  await link.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
}

// The previous link's tooltip stays on screen for a moment while the next link's tooltip opens.
async function expectOnlyTooltip(page: Page, text: string): Promise<void> {
  await expect(page.getByRole("tooltip").filter({ hasText: text })).toHaveCount(1);
  await expect(page.getByRole("tooltip")).toHaveCount(1);
}

async function leaveFileLink(page: Page): Promise<void> {
  await page.mouse.move(5, 5);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
}

async function openLinkedFile(page: Page): Promise<void> {
  await page.getByRole("link", { name: "the guide", exact: true }).click();
  await expect(page.getByTestId("markdown-preview-frame")).toContainText("Example guide");
  await leaveFileLink(page);
}

async function returnToAgent(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Tooltip regression", exact: true }).click();
  await expect(page.getByRole("link", { name: "the guide", exact: true })).toBeVisible();
  await leaveFileLink(page);
}

async function switchToFileTab(page: Page): Promise<void> {
  await page.getByRole("button", { name: "guide.md", exact: true }).click();
  await expect(page.getByTestId("markdown-preview-frame")).toContainText("Example guide");
  await leaveFileLink(page);
}

test("opening an assistant file link dismisses its tooltip over the file tab", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "tooltip-5811-",
    title: "Tooltip regression",
    featureValues: {
      mockStreamingAssistantResponse: "Read [the guide](./guide.md).",
      mockStreamingAssistantIntervalMs: 5,
    },
  });
  try {
    await writeFile(
      path.join(agent.cwd, "guide.md"),
      "# Example guide\n\n" + "Plain paragraph.\n\n".repeat(150),
    );
    await openAgentRoute(page, agent);
    await agent.client.sendAgentMessage(agent.agentId, "Show the file link.");
    await agent.client.waitForFinish(agent.agentId, 30_000);

    await readFileLinkTooltip(page);
    await leaveFileLink(page);
    await readFileLinkTooltip(page);
    await openLinkedFile(page);
    await returnToAgent(page);
    await readFileLinkTooltip(page);
    await switchToFileTab(page);
    await returnToAgent(page);
    await readFileLinkTooltip(page);
    await leaveFileLink(page);
  } finally {
    await agent.cleanup();
  }
});

async function readLinkedGuide(page: Page, linkName: string, content: string): Promise<void> {
  await page.getByRole("link", { name: linkName, exact: true }).click();
  await expect(page.getByTestId("markdown-preview-frame").filter({ visible: true })).toContainText(
    content,
  );
}

async function returnToNestedLinks(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Nested file links", exact: true }).click();
  await expect(page.getByRole("link", { name: "nested guide", exact: true })).toBeVisible();
}

test("assistant directory paths find nested files and preserve exact workspace paths", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "nested-file-link-",
    title: "Nested file links",
    featureValues: {
      mockStreamingAssistantResponse:
        "Read [nested guide](schema/x.md), [exact guide](schema/exact.md), and [missing guide](schema/missing.md).",
      mockStreamingAssistantIntervalMs: 5,
    },
  });
  try {
    await mkdir(path.join(agent.cwd, "repo-a/schema"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: path.join(agent.cwd, "repo-a") });
    await writeFile(
      path.join(agent.cwd, "repo-a/schema/x.md"),
      "# Nested file content\n\nDetails\n",
    );
    await mkdir(path.join(agent.cwd, "schema"), { recursive: true });
    await writeFile(path.join(agent.cwd, "schema/exact.md"), "# Exact file content\n");
    await writeFile(path.join(agent.cwd, "repo-a/schema/exact.md"), "# Wrong nested content\n");
    await openAgentRoute(page, agent);
    await agent.client.sendAgentMessage(agent.agentId, "Show the file links.");
    await agent.client.waitForFinish(agent.agentId, 30_000);

    await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeEnabled();
    await readLinkedGuide(page, "nested guide", "Nested file content");
    await returnToNestedLinks(page);
    await readLinkedGuide(page, "exact guide", "Exact file content");
    await returnToNestedLinks(page);
    await page.getByRole("link", { name: "missing guide", exact: true }).click();
    await expect(page.getByText("File not found", { exact: true })).toBeVisible();
  } finally {
    await agent.cleanup();
  }
});

test("chat Markdown links show destination and title tooltips on hover and keyboard focus", async ({
  page,
}, testInfo) => {
  testInfo.setTimeout(120_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "markdown-link-tooltips-",
    title: "Markdown link tooltips",
    featureValues: {
      mockStreamingAssistantResponse: [
        "Visit [Paseo Docs](https://paseo.sh/docs),",
        '[API](https://paseo.sh/api "API Reference"),',
        "[editor](vscode://file/tmp/a.ts),",
        "[worker](paseo://h/srv-1/agent/agent-2),",
        "[the guide](./guide.md),",
        "and https://example.com.",
      ].join(" "),
      mockStreamingAssistantIntervalMs: 5,
    },
  });
  try {
    await writeFile(path.join(agent.cwd, "guide.md"), "# Example guide\n");
    await openAgentRoute(page, agent);
    await agent.client.sendAgentMessage(agent.agentId, "Show Markdown links.");
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeEnabled();

    await test.step("aliased external, titled, custom-scheme, paseo://, and file links show tooltips on hover", async () => {
      await expectLinkTooltipOnHover(page, "Paseo Docs", ["https://paseo.sh/docs"]);
      await leaveFileLink(page);

      await expectLinkTooltipOnHover(page, "API", ["API Reference", "https://paseo.sh/api"]);
      await leaveFileLink(page);

      await expectLinkTooltipOnHover(page, "editor", ["vscode://file/tmp/a.ts"]);
      await leaveFileLink(page);

      await expectLinkTooltipOnHover(page, "worker", ["paseo://h/srv-1/agent/agent-2"]);
      await leaveFileLink(page);

      await expectLinkTooltipOnHover(page, "the guide", ["guide.md"]);
      await leaveFileLink(page);
    });

    await test.step("bare autolink skips redundant tooltip on hover and keyboard focus", async () => {
      await page.getByRole("link", { name: "https://example.com", exact: true }).hover();
      await page.waitForTimeout(500);
      await expect(page.getByRole("tooltip")).toHaveCount(0);

      await tabToLink(page, "https://example.com");
      await expect(page.getByRole("tooltip")).toHaveCount(0);
    });

    await test.step("keyboard Tab focus opens and closes destination tooltips", async () => {
      await tabToLink(page, "Paseo Docs");
      await expectOnlyTooltip(page, "https://paseo.sh/docs");

      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "API", exact: true })).toBeFocused();
      await expectOnlyTooltip(page, "API Reference");
      await expect(page.getByRole("tooltip")).toContainText("https://paseo.sh/api");

      await page.getByRole("textbox", { name: "Message agent..." }).first().click();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
    });
  } finally {
    await agent.cleanup();
  }
});
