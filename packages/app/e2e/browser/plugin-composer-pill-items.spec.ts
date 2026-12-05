import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import { seedWorkspace } from "../support/helpers/seed-client";

const PLUGIN_ID = "composer-pill-items-e2e";
const WIDE = { width: 1440, height: 900 };
const COMPACT = { width: 390, height: 844 };

function pluginSource(workspaceId: string, agentId: string): string {
  return `import React from "react";
import { Pressable, Text, View } from "react-native";
import { useWorkspace } from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";

function InboxScreen({ theme, params }) {
  return (
    <View style={{ flex: 1, padding: 24, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>Inbox screen for {params.agentId}</Text>
    </View>
  );
}

function InboxPopover({ theme, layout, close, openScreen }) {
  const workspaceName = useWorkspace(${JSON.stringify(workspaceId)}, (w) => w.name);
  return (
    <View style={{ padding: 12, gap: 10 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 16 }}>Inbox decisions</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>Workspace: {workspaceName}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        Presentation: {layout.compact ? "compact" : "wide"}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open inbox screen"
        onPress={() => openScreen({ screenId: "inbox", params: { agentId: ${JSON.stringify(agentId)} } })}
      >
        <Text style={{ color: theme.colors.foreground }}>Open screen</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close inbox popover"
        onPress={close}
      >
        <Text style={{ color: theme.colors.foreground }}>Done</Text>
      </Pressable>
    </View>
  );
}

function TallDecisionsPopover({ theme, close }) {
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View
        testID="tall-popover-header"
        style={{
          paddingHorizontal: 14,
          paddingVertical: 12,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Open decisions</Text>
      </View>
      <ScrollView testID="tall-popover-scroll" style={{ flex: 1 }}>
        {Array.from({ length: 24 }, (_, index) => (
          <View
            key={index}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foreground }}>{"Decision item " + index}</Text>
          </View>
        ))}
      </ScrollView>
      <View
        testID="tall-popover-footer"
        style={{
          paddingHorizontal: 14,
          paddingVertical: 12,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Submit decisions"
          onPress={close}
          style={{
            paddingVertical: 8,
            paddingHorizontal: 12,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground }}>Submit</Text>
        </Pressable>
      </View>
    </View>
  );
}

function TallDecisionsPill({ openPopover }) {
  return (
    <ComposerPill
      icon="ListChecks"
      label="All decisions"
      onPress={() => openPopover(TallDecisionsPopover)}
    />
  );
}

function LivePopover({ theme, close }) {
  return (
    <View style={{ padding: 12, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>Live popover content</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Trigger live update"
        onPress={() => updateLivePopover?.()}
      >
        <Text style={{ color: theme.colors.foreground }}>Update</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Close live popover"
        onPress={close}
      >
        <Text style={{ color: theme.colors.foreground }}>Close</Text>
      </Pressable>
    </View>
  );
}

let updateLivePopover = null;

function QuietPill({ workspaceId }) {
  const name = useWorkspace(workspaceId, (w) => w.name);
  if (name !== "Show quiet pill") return null;
  return <ComposerPill icon="Sparkles" label="Quiet" onPress={() => {}} />;
}

let finishAction = () => {};
let actionAttempts = 0;

function ActionPill() {
  const [checks, setChecks] = React.useState(0);
  return (
    <ComposerPill
      icon="Play"
      label={checks === 0 ? "Run check" : "Checks · " + checks}
      title="Run check action"
      onPress={async () => {
        actionAttempts += 1;
        if (actionAttempts === 1) throw new Error("Action check failed");
        await new Promise((resolve) => {
          finishAction = resolve;
        });
        setChecks((n) => n + 1);
      }}
    />
  );
}

function InboxPill({ openPopover }) {
  return (
    <ComposerPill
      icon="Inbox"
      label="2 decisions"
      onPress={() => openPopover(InboxPopover)}
    />
  );
}

export default function contribute(client) {
  const workspaceId = ${JSON.stringify(workspaceId)};
  const agentId = ${JSON.stringify(agentId)};
  client.addScreen({ id: "inbox", title: "Inbox Screen", Component: InboxScreen });
  const removeQuiet = client.addComposerPillItem({ id: "quiet", title: "Quiet", Component: QuietPill });
  const removeAction = client.addComposerPillItem({ id: "action", title: "Run check", Component: ActionPill });
  const removeInbox = client.addComposerPillItem({ id: "inbox", title: "Inbox decisions", Component: InboxPill });
  const removeTall = client.addComposerPillItem({ id: "tall", title: "All decisions", Component: TallDecisionsPill });

  const live = client.addComposerPill({
    id: "live-popover",
    workspaceId,
    agentId,
    button: {
      title: "Live popover",
      icon: "Eye",
      label: "Live",
      behavior: { kind: "popover", Content: LivePopover },
    },
  });

  const dynamicMenu = client.addComposerPill({
    id: "dynamic-menu",
    workspaceId,
    agentId,
    button: {
      title: "Dynamic menu",
      icon: "List",
      label: "Decisions",
      behavior: {
        kind: "menu",
        items: [
          {
            kind: "item",
            id: "D42",
            title: "Decision D42",
            behavior: {
              kind: "action",
              onPress() {
                dynamicMenu.update({ label: "Picked D42" });
              },
            },
          },
        ],
      },
    },
  });

  client.addCommandCenterItem({
    id: "finish-check",
    title: "Finish check action",
    icon: "Check",
    context: "workspace",
    onSelect: () => finishAction(),
  });
  updateLivePopover = () =>
    live.update({
      label: "Live · 2",
      behavior: { kind: "popover", Content: LivePopover },
    });

  return () => {
    finishAction();
    removeQuiet();
    removeAction();
    removeInbox();
    removeTall();
    live.remove();
    dynamicMenu.remove();
  };
}
`;
}

async function runCommand(page: Page, title: string) {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}

async function expectStill(subject: Locator) {
  let previous: Buffer | null = null;
  await expect
    .poll(
      async () => {
        const current = await subject.screenshot();
        const still = previous !== null && current.equals(previous);
        previous = current;
        return still;
      },
      { intervals: [150] },
    )
    .toBe(true);
}

async function qaScreenshot(page: Page, name: string) {
  const directory = process.env.PASEO_QA_SCREENSHOT_DIR;
  if (!directory) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

test("declarative addComposerPillItem + ComposerPill and imperative pill fixes work end-to-end", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "composer-pill-items-" });
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Declarative composer pills",
    model: "e2e-fast-stream",
    modeId: "load-test",
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const config = await client.getDaemonConfig();
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-pill-items-"));
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.client.tsx"),
      pluginSource(workspace.workspaceId, agent.id),
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);

    await page.setViewportSize(WIDE);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
    await page.goto(buildAgentRoute(workspace.workspaceId, agent.id));

    const actionPill = page.getByRole("button", { name: "Run check action", exact: true });
    const inboxPill = page.getByRole("button", { name: "2 decisions", exact: true });
    await expect(actionPill).toBeVisible();
    await expect(inboxPill).toBeVisible();

    await test.step("null items leave no empty gap in the composer track", async () => {
      await expect(page.getByRole("button", { name: "Quiet", exact: true })).toHaveCount(0);
      const actionBox = (await actionPill.boundingBox())!;
      const inboxBox = (await inboxPill.boundingBox())!;
      expect(Math.abs(actionBox.y - inboxBox.y)).toBeLessThan(2);
      expect(actionBox.height).toBeGreaterThanOrEqual(32);
      expect(inboxBox.height).toBeGreaterThanOrEqual(32);
      // 4px track gap between adjacent pills with no empty wrapper gap in between.
      expect(inboxBox.x - (actionBox.x + actionBox.width)).toBeLessThanOrEqual(8);
      await qaScreenshot(page, "01-desktop-track");
    });

    await test.step("ComposerPill shows error toast on rejection, enters pending busy state, and recovers", async () => {
      await actionPill.click();
      await expect(page.getByText("Action check failed", { exact: true })).toBeVisible();
      await expect(actionPill).toBeEnabled();

      await actionPill.click();
      await expect(actionPill).toBeDisabled();
      await expect(actionPill).toHaveAttribute("aria-busy", "true");
      await qaScreenshot(page, "02-desktop-pill-pending");

      await runCommand(page, "Finish check action");
      await expect(actionPill).toBeEnabled();
      await expect(actionPill).toContainText("Checks · 1");
    });

    await test.step("openPopover anchors above the pill on desktop, dismisses cleanly, and openScreen navigates", async () => {
      await inboxPill.click();
      const popoverTitle = page.getByText("Inbox decisions", { exact: true });
      await expect(popoverTitle).toBeInViewport();
      await expect(page.getByText("Presentation: wide", { exact: true })).toBeVisible();
      await expectStill(popoverTitle);

      const pillBox = (await inboxPill.boundingBox())!;
      const popoverBox = (await page
        .getByTestId(`plugin-composer-pill-${PLUGIN_ID}-inbox-popover`)
        .boundingBox())!;
      expect(popoverBox.y + popoverBox.height).toBeLessThanOrEqual(pillBox.y + 1);
      expect(Math.abs(popoverBox.x - pillBox.x)).toBeLessThan(80);
      await qaScreenshot(page, "03-desktop-popover");

      await page.keyboard.press("Escape");
      await expect(popoverTitle).toHaveCount(0);

      await inboxPill.click();
      await expect(popoverTitle).toBeVisible();
      await page.getByRole("button", { name: "Open inbox screen", exact: true }).click();
      await expect(popoverTitle).toHaveCount(0);
      await expect(page.getByText(`Inbox screen for ${agent.id}`, { exact: true })).toBeVisible();
      await page.getByTestId("plugin-surface-close").click();
      await expect(inboxPill).toBeVisible();
    });

    await test.step("imperative PluginButtonStore fixes: same-Content popover stays open on update and dynamic menu IDs work", async () => {
      const livePill = page.getByRole("button", { name: "Live popover", exact: true });
      await livePill.click();
      await expect(page.getByText("Live popover content", { exact: true })).toBeVisible();

      await page.getByRole("button", { name: "Trigger live update", exact: true }).click();
      await expect(livePill).toContainText("Live · 2");
      await expect(page.getByText("Live popover content", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Close live popover", exact: true }).click();
      await expect(page.getByText("Live popover content", { exact: true })).toHaveCount(0);

      const menuPill = page.getByRole("button", { name: "Dynamic menu", exact: true });
      await menuPill.click();
      await page.getByRole("menuitem", { name: "Decision D42", exact: true }).click();
      await expect(menuPill).toContainText("Picked D42");
    });

    await test.step("on compact layouts openPopover renders a bottom sheet and dismisses cleanly", async () => {
      await page.setViewportSize(COMPACT);
      await expect(inboxPill).toBeVisible();
      await inboxPill.click();
      const compactLabel = page.getByText("Presentation: compact", { exact: true });
      await expect(compactLabel).toBeInViewport();
      const sheetBox = (await compactLabel.boundingBox())!;
      expect(sheetBox.y).toBeGreaterThan(COMPACT.height / 2);
      await qaScreenshot(page, "04-compact-sheet");
      await page.getByRole("button", { name: "Close inbox popover", exact: true }).click();
      await expect(compactLabel).toHaveCount(0);
    });

    await test.step("tall raw-canvas popover caps at <= 440px on desktop and <= 80% on compact sheet with pinned header/footer and scrolling body", async () => {
      const tallPill = page.getByRole("button", { name: "All decisions", exact: true });
      await page.setViewportSize(WIDE);
      await expect(tallPill).toBeVisible();
      await tallPill.click();

      const desktopSurface = page.getByTestId(`plugin-composer-pill-${PLUGIN_ID}-tall-popover`);
      const desktopHeader = page.getByTestId("tall-popover-header");
      const desktopFooter = page.getByTestId("tall-popover-footer");
      const desktopScroll = page.getByTestId("tall-popover-scroll");
      await expect(desktopHeader).toBeVisible();
      await expect(desktopFooter).toBeVisible();
      await expectStill(desktopHeader);

      const desktopSurfaceBox = (await desktopSurface.boundingBox())!;
      const desktopHeaderBox = (await desktopHeader.boundingBox())!;
      const desktopFooterBox = (await desktopFooter.boundingBox())!;
      expect(desktopSurfaceBox.height).toBeLessThanOrEqual(441);
      // 0px outer padding (1px surface border only).
      expect(Math.abs(desktopHeaderBox.y - desktopSurfaceBox.y - 1)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(
          desktopSurfaceBox.y +
            desktopSurfaceBox.height -
            (desktopFooterBox.y + desktopFooterBox.height) -
            1,
        ),
      ).toBeLessThanOrEqual(1);

      const desktopCanScroll = await desktopScroll.evaluate(
        (node) => node.scrollHeight > node.clientHeight + 1,
      );
      expect(desktopCanScroll).toBe(true);
      await desktopScroll.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await expect(page.getByText("Decision item 23", { exact: true })).toBeVisible();
      expect((await desktopHeader.boundingBox())!.y).toBe(desktopHeaderBox.y);
      expect((await desktopFooter.boundingBox())!.y).toBe(desktopFooterBox.y);
      await qaScreenshot(page, "05-desktop-tall-popover");

      await page.getByRole("button", { name: "Submit decisions", exact: true }).click();
      await expect(desktopHeader).toHaveCount(0);

      await page.setViewportSize(COMPACT);
      await tallPill.click();
      const sheetContent = page.getByTestId(
        `plugin-composer-pill-${PLUGIN_ID}-tall-popover-content`,
      );
      await expect(sheetContent).toBeVisible();
      await expectStill(sheetContent);

      const compactBox = (await sheetContent.boundingBox())!;
      const compactHeaderBox = (await desktopHeader.boundingBox())!;
      const compactFooterBox = (await desktopFooter.boundingBox())!;
      expect(compactBox.height).toBeLessThanOrEqual(COMPACT.height * 0.8 + 1);
      expect(compactFooterBox.y + compactFooterBox.height).toBeLessThanOrEqual(COMPACT.height + 1);
      const compactCanScroll = await desktopScroll.evaluate(
        (node) => node.scrollHeight > node.clientHeight + 1,
      );
      expect(compactCanScroll).toBe(true);
      await desktopScroll.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await expect(page.getByText("Decision item 23", { exact: true })).toBeVisible();
      expect((await desktopHeader.boundingBox())!.y).toBe(compactHeaderBox.y);
      expect((await desktopFooter.boundingBox())!.y).toBe(compactFooterBox.y);
      await qaScreenshot(page, "06-compact-tall-sheet");
      await page.getByRole("button", { name: "Submit decisions", exact: true }).click();
      await expect(desktopHeader).toHaveCount(0);
    });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: config.config.pluginsEnabled });
    await client.close();
    await rm(directory, { recursive: true, force: true });
    await workspace.cleanup();
  }
});
