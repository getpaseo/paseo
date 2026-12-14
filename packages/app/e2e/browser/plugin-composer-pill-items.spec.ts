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

function InboxPopover({ theme, layout, close, openScreen, workspaceId, agentId }) {
  const workspaceName = useWorkspace(${JSON.stringify(workspaceId)}, (w) => w.name);
  return (
    <View style={{ padding: 12, gap: 10 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 16 }}>Inbox decisions</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>Workspace: {workspaceName}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        Pill IDs: {workspaceId} / {agentId}
      </Text>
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

function RevealResultsPopover({ theme, close }) {
  const [clicks, setClicks] = React.useState(0);
  const [revealed, setRevealed] = React.useState(false);
  return (
    <View style={revealed ? { flex: 1, minHeight: 0 } : { padding: 12, gap: 8 }}>
      <View
        testID="reveal-popover-header"
        style={{
          paddingHorizontal: revealed ? 14 : 0,
          paddingVertical: revealed ? 10 : 0,
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Reveal count: " + clicks}
          onPress={() => setClicks((count) => count + 1)}
        >
          <Text style={{ color: theme.colors.foreground }}>{"Reveal count: " + clicks}</Text>
        </Pressable>
        {revealed ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Show results"
            onPress={() => setRevealed(true)}
          >
            <Text style={{ color: theme.colors.foreground }}>Show results</Text>
          </Pressable>
        )}
      </View>
      {revealed ? (
        <ScrollView testID="reveal-popover-scroll" style={{ flex: 1 }}>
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
              <Text style={{ color: theme.colors.foreground }}>{"Result item " + index}</Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
      <View style={{ paddingHorizontal: revealed ? 14 : 0, paddingVertical: revealed ? 10 : 0 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close reveal popover"
          onPress={close}
        >
          <Text style={{ color: theme.colors.foreground }}>Close results</Text>
        </Pressable>
      </View>
    </View>
  );
}

function RevealResultsPill({ openPopover }) {
  return (
    <ComposerPill
      icon="Search"
      label="Lazy results"
      onPress={() => openPopover(RevealResultsPopover)}
    />
  );
}

function FixedScrollPopover({ theme, close }) {
  const [expanded, setExpanded] = React.useState(false);
  const [height, setHeight] = React.useState(600);
  const [extraFooterAction, setExtraFooterAction] = React.useState(false);
  const [filtered, setFiltered] = React.useState(false);
  return (
    <View style={expanded ? { flex: 1, minHeight: 0 } : undefined}>
      <View testID="fixed-scroll-header" style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Fixed viewport</Text>
        <Pressable accessibilityRole="button" onPress={() => setHeight(120)}>
          <Text style={{ color: theme.colors.foreground }}>Shrink fixed viewport</Text>
        </Pressable>
      </View>
      <ScrollView testID="fixed-scroll-body" style={expanded ? { flex: 1 } : { height }}>
        {Array.from({ length: filtered ? 1 : 16 }, (_, index) => (
          <View key={index} style={{ height: 40, justifyContent: "center", paddingHorizontal: 14 }}>
            <Text style={{ color: theme.colors.foreground }}>{"Fixed row " + index}</Text>
          </View>
        ))}
      </ScrollView>
      <View
        testID="fixed-scroll-footer"
        style={{ gap: 8, paddingHorizontal: 14, paddingVertical: 10 }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Filter fixed rows"
            onPress={() => setFiltered((value) => !value)}
          >
            <Text style={{ color: theme.colors.foreground }}>Filter rows</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add footer action"
            onPress={() => setExtraFooterAction((value) => !value)}
          >
            <Text style={{ color: theme.colors.foreground }}>Add footer action</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Expand fixed viewport"
            onPress={() => setExpanded((value) => !value)}
          >
            <Text style={{ color: theme.colors.foreground }}>
              {expanded ? "Collapse fixed" : "Expand fixed"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close fixed viewport"
            onPress={close}
          >
            <Text style={{ color: theme.colors.foreground }}>Close fixed</Text>
          </Pressable>
        </View>
        {extraFooterAction ? (
          <View testID="fixed-scroll-extra-action" style={{ height: 48, justifyContent: "center" }}>
            <Text style={{ color: theme.colors.foreground }}>Secondary footer action</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

function FixedScrollPill({ openPopover }) {
  return (
    <ComposerPill
      icon="PanelTop"
      label="Fixed scroll"
      onPress={() => openPopover(FixedScrollPopover)}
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
  const removeReveal = client.addComposerPillItem({ id: "reveal", title: "Reveal results", Component: RevealResultsPill });
  const removeFixed = client.addComposerPillItem({ id: "fixed", title: "Fixed viewport", Component: FixedScrollPill });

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
    removeReveal();
    removeFixed();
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
  let previous: {
    buffer: Buffer;
    box: { x: number; y: number; width: number; height: number };
  } | null = null;
  await expect
    .poll(
      async () => {
        const box = await subject.boundingBox();
        if (!box || box.width <= 0 || box.height <= 0) {
          previous = null;
          return false;
        }
        const buffer = await subject.screenshot();
        const still =
          previous !== null &&
          Math.abs(box.x - previous.box.x) < 0.5 &&
          Math.abs(box.y - previous.box.y) < 0.5 &&
          Math.abs(box.width - previous.box.width) < 0.5 &&
          Math.abs(box.height - previous.box.height) < 0.5 &&
          buffer.equals(previous.buffer);
        previous = { buffer, box };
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

async function scrollToEndAndExpectPinned(options: {
  page: Page;
  header: Locator;
  footer: Locator;
  scroll: Locator;
  bottomItemLabel: string;
}) {
  const { page, header, footer, scroll, bottomItemLabel } = options;
  const initialHeaderY = (await header.boundingBox())!.y;
  const initialFooterY = (await footer.boundingBox())!.y;
  const canScroll = await scroll.evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  expect(canScroll).toBe(true);
  await scroll.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(page.getByText(bottomItemLabel, { exact: true })).toBeVisible();
  expect((await header.boundingBox())!.y).toBe(initialHeaderY);
  expect((await footer.boundingBox())!.y).toBe(initialFooterY);
}

async function expectPinnedScrollableDesktopPopover(page: Page, pluginId: string) {
  const surface = page.getByTestId(`plugin-composer-pill-${pluginId}-tall-popover`);
  const header = page.getByTestId("tall-popover-header");
  const footer = page.getByTestId("tall-popover-footer");
  const scroll = page.getByTestId("tall-popover-scroll");

  await expect(header).toBeVisible();
  await expect(footer).toBeVisible();
  await expectStill(header);

  const surfaceBox = (await surface.boundingBox())!;
  const headerBox = (await header.boundingBox())!;
  const footerBox = (await footer.boundingBox())!;
  expect(surfaceBox.height).toBeLessThanOrEqual(441);
  // 0px outer padding (1px surface border only).
  expect(Math.abs(headerBox.y - surfaceBox.y - 1)).toBeLessThanOrEqual(1);
  expect(
    Math.abs(surfaceBox.y + surfaceBox.height - (footerBox.y + footerBox.height) - 1),
  ).toBeLessThanOrEqual(1);

  await scrollToEndAndExpectPinned({
    page,
    header,
    footer,
    scroll,
    bottomItemLabel: "Decision item 23",
  });
}

async function expectPinnedScrollableCompactSheet(page: Page, pluginId: string) {
  const sheetContent = page.getByTestId(`plugin-composer-pill-${pluginId}-tall-popover-content`);
  const header = page.getByTestId("tall-popover-header");
  const footer = page.getByTestId("tall-popover-footer");
  const scroll = page.getByTestId("tall-popover-scroll");

  await expect(sheetContent).toBeVisible();
  await expect(footer).toBeInViewport();
  await expectStill(sheetContent);

  const sheetBox = (await sheetContent.boundingBox())!;
  const footerBox = (await footer.boundingBox())!;
  expect(sheetBox.height).toBeLessThanOrEqual(COMPACT.height * 0.8 + 1);
  expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(COMPACT.height + 1);

  await scrollToEndAndExpectPinned({
    page,
    header,
    footer,
    scroll,
    bottomItemLabel: "Decision item 23",
  });
}

async function expectRevealedScrollerPreservesCompactState(page: Page, pluginId: string) {
  const revealPill = page.getByRole("button", { name: "Lazy results", exact: true });
  await expect(revealPill).toBeVisible();
  await revealPill.click();

  const sheetContent = page.getByTestId(`plugin-composer-pill-${pluginId}-reveal-popover-content`);
  await expect(sheetContent).toBeVisible();
  await expect(page.getByRole("button", { name: "Reveal count: 0", exact: true })).toBeInViewport();
  await expectStill(sheetContent);

  await page.getByRole("button", { name: "Reveal count: 0", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reveal count: 1", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Show results", exact: true }).click();

  const scroll = page.getByTestId("reveal-popover-scroll");
  await expect(scroll).toBeVisible();
  await expectStill(sheetContent);
  // Revealing a ScrollView in an open sheet must keep plugin state mounted and cap sheet height.
  await expect(page.getByRole("button", { name: "Reveal count: 1", exact: true })).toBeVisible();
  expect((await sheetContent.boundingBox())!.height).toBeLessThanOrEqual(COMPACT.height * 0.8 + 1);
  await scroll.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(page.getByText("Result item 23", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Close reveal popover", exact: true }).click();
  await expect(scroll).toHaveCount(0);
}

async function expectCompactSheetHugsFixedScrollPopover(page: Page, pluginId: string) {
  const fixedPill = page.getByRole("button", { name: "Fixed scroll", exact: true });
  await expect(fixedPill).toBeVisible();
  await fixedPill.click();

  const sheetContent = page.getByTestId(`plugin-composer-pill-${pluginId}-fixed-popover-content`);
  const scroll = page.getByTestId("fixed-scroll-body");
  await expect(sheetContent).toBeVisible();
  await expect.poll(async () => (await sheetContent.boundingBox())!.height).toBeGreaterThan(600);
  await page.getByRole("button", { name: "Shrink fixed viewport", exact: true }).click();
  await expect.poll(async () => (await sheetContent.boundingBox())!.height).toBeLessThan(340);
  await expect(page.getByTestId("fixed-scroll-footer")).toBeInViewport();
  await expectStill(sheetContent);

  const sheetBox = (await sheetContent.boundingBox())!;
  const footerBox = (await page.getByTestId("fixed-scroll-footer").boundingBox())!;
  // A 120px fixed-height ScrollView with short header/footer must hug its own ~200-260px height
  // rather than expanding to the 80% sheet cap (675px).
  expect(sheetBox.height).toBeLessThan(340);
  expect(
    Math.abs(sheetBox.y + sheetBox.height - (footerBox.y + footerBox.height)),
  ).toBeLessThanOrEqual(2);
  await scroll.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(page.getByText("Fixed row 15", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Add footer action", exact: true }).click();
  await expectStill(sheetContent);
  const grownSheetBox = (await sheetContent.boundingBox())!;
  const extraActionBox = (await page.getByTestId("fixed-scroll-extra-action").boundingBox())!;
  expect(grownSheetBox.height).toBeGreaterThanOrEqual(sheetBox.height + 40);
  expect(extraActionBox.y + extraActionBox.height).toBeLessThanOrEqual(
    grownSheetBox.y + grownSheetBox.height + 2,
  );

  await page.getByRole("button", { name: "Add footer action", exact: true }).click();
  await expectStill(sheetContent);

  await page.getByRole("button", { name: "Filter fixed rows", exact: true }).click();
  await expectStill(sheetContent);
  const filteredBox = (await sheetContent.boundingBox())!;
  const filteredFooterBox = (await page.getByTestId("fixed-scroll-footer").boundingBox())!;
  expect(Math.abs(filteredBox.height - sheetBox.height)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(filteredBox.y + filteredBox.height - (filteredFooterBox.y + filteredFooterBox.height)),
  ).toBeLessThanOrEqual(2);

  await page.getByRole("button", { name: "Filter fixed rows", exact: true }).click();
  await expectStill(sheetContent);

  await page.getByRole("button", { name: "Expand fixed viewport", exact: true }).click();
  await expectStill(sheetContent);
  const expandedBox = (await sheetContent.boundingBox())!;
  const expandedScrollBox = (await scroll.boundingBox())!;
  expect(expandedBox.height).toBeGreaterThan(450);
  expect(expandedBox.height).toBeLessThanOrEqual(COMPACT.height * 0.8 + 2);
  expect(expandedScrollBox.height).toBeGreaterThan(300);

  await page.getByRole("button", { name: "Expand fixed viewport", exact: true }).click();
  await expectStill(sheetContent);
  const collapsedBox = (await sheetContent.boundingBox())!;
  expect(collapsedBox.height).toBeLessThan(340);

  await page.getByRole("button", { name: "Close fixed viewport", exact: true }).click();
  await expect(scroll).toHaveCount(0);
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
      await expect(
        page.getByText(`Pill IDs: ${workspace.workspaceId} / ${agent.id}`, { exact: true }),
      ).toBeVisible();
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

      await expectPinnedScrollableDesktopPopover(page, PLUGIN_ID);
      await qaScreenshot(page, "05-desktop-tall-popover");
      await page.getByRole("button", { name: "Submit decisions", exact: true }).click();
      await expect(page.getByTestId("tall-popover-header")).toHaveCount(0);

      await page.setViewportSize(COMPACT);
      await tallPill.click();
      await expectPinnedScrollableCompactSheet(page, PLUGIN_ID);
      await qaScreenshot(page, "06-compact-tall-sheet");
      await page.getByRole("button", { name: "Submit decisions", exact: true }).click();
      await expect(page.getByTestId("tall-popover-header")).toHaveCount(0);
    });

    await test.step("compact raw-canvas sheet preserves plugin state when revealing a ScrollView via user action", async () => {
      await page.setViewportSize(COMPACT);
      await expectRevealedScrollerPreservesCompactState(page, PLUGIN_ID);
    });

    await test.step("compact raw-canvas sheet hugs a fixed-height ScrollView without expanding to 80%", async () => {
      await page.setViewportSize(COMPACT);
      await expectCompactSheetHugsFixedScrollPopover(page, PLUGIN_ID);
    });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: config.config.pluginsEnabled });
    await client.close();
    await rm(directory, { recursive: true, force: true });
    await workspace.cleanup();
  }
});
