import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { submitMessageWithButton } from "../support/helpers/composer";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
import { runCommand } from "../support/helpers/plugin-sidebar-items";
import {
  closeSheet,
  expectNoSheetOpen,
  expectOneSheetOpen,
  promptMentioning,
  sheet,
} from "../support/helpers/sheet";
import {
  closeMobileExplorer,
  expectMobileExplorerHidden,
  expectMobileExplorerVisible,
  openMobileAgentSidebar,
  selectWorkspaceInSidebar,
} from "../support/helpers/sidebar";
import { getServerId } from "../support/helpers/server-id";

const WIDE = { width: 1600, height: 900 };
const COMPACT = { width: 390, height: 844 };
const AGENT_TITLE = "Layout agent";
const FILE_LINK = "README.md:1";
const NO_FILE = "Focus a file to see its outline";

const REPO_FILES = [
  { path: "README.md", content: "# Guide\n\n## Install\n" },
  { path: "notes.md", content: "# Notes\n\n## Open questions\n" },
  { path: "src/app.ts", content: "// TODO: handle errors\nexport const ready = true;\n" },
];

const REVIEW_TAB = "workspace-tab-plugin_agent_16_workspace-layout_6_review_";
const FINDINGS_TAB = "workspace-tab-plugin_workspace_16_workspace-layout_8_findings";
const OUTLINE_TAB = "workspace-tab-plugin_workspace_16_workspace-layout_7_outline";
const VISIBLE_TAB = "workspace-tab-plugin_workspace_16_workspace-layout_7_visible";

async function withLayoutExample(
  initialPrompt: string | undefined,
  run: (agent: { agentId: string; workspaceId: string }) => Promise<void>,
): Promise<void> {
  const example = await copyPluginExample("workspace-layout");
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-workspace-layout-",
    title: AGENT_TITLE,
    repo: { files: REPO_FILES },
    initialPrompt,
  });
  try {
    await withPluginInstalled(example.directory, () => run(workspace));
  } finally {
    await workspace.cleanup();
    await example.cleanup();
  }
}

async function withPluginInstalled(directory: string, run: () => Promise<void>): Promise<void> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await run();
  } finally {
    await client.removePlugin("workspace-layout").catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await client.close();
  }
}

/** `/open-elsewhere <id>` opens a file in that workspace, then one where the command ran. */
const OPEN_ELSEWHERE_ENTRY = `import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  client.addSlashCommand({
    name: "open-elsewhere",
    description: "Open a file there, then one here",
    argumentHint: "<workspaceId>",
    context: "agent",
    onSubmit({ args, workspaceLayout }) {
      const there = client.workspaceLayout(args.trim());
      there.open({ panelId: "paseo/file", params: { path: "README.md" } });
      workspaceLayout.open({ panelId: "paseo/file", params: { path: "notes.md" } });
    },
  });
  return () => {};
}
`;

async function withTwoWorkspaces(
  run: (workspaces: {
    first: { agentId: string; workspaceId: string };
    second: { agentId: string; workspaceId: string };
  }) => Promise<void>,
): Promise<void> {
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), OPEN_ELSEWHERE_ENTRY);
  const seed = (title: string) =>
    seedMockAgentWorkspace({
      repoPrefix: "plugin-workspace-layout-",
      title,
      repo: { files: REPO_FILES },
    });
  const first = await seed("First agent");
  const second = await seed("Second agent");
  try {
    await withPluginInstalled(example.directory, () => run({ first, second }));
  } finally {
    await second.cleanup();
    await first.cleanup();
    await example.cleanup();
  }
}

/** A panel that prints whether it is visible, and a command that opens it in the main pane. */
const VISIBLE_ENTRY = `import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text } from "react-native";

function VisiblePanel({ visible }: PluginWorkspacePanelProps) {
  return <Text testID="panel-visible">{visible ? "visible" : "hidden"}</Text>;
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({ id: "visible", title: "Visible", icon: "Eye", Component: VisiblePanel });
  client.addCommandCenterItem({
    id: "open-visible",
    title: "Open visible panel",
    icon: "Eye",
    context: "workspace",
    onSelect: ({ workspaceLayout }) => {
      workspaceLayout.open({ panelId: "visible" });
    },
  });
  return () => {};
}
`;

/** Picks a workspace in a phone's agent list. */
async function switchToWorkspace(page: Page, workspaceId: string): Promise<void> {
  await openMobileAgentSidebar(page);
  await selectWorkspaceInSidebar(page, workspaceId);
  await expect(
    page.getByTestId(`workspace-deck-entry-${getServerId()}:${workspaceId}`),
  ).toBeVisible();
  await expect(composerIn(page.locator("body"))).toBeEditable({ timeout: 30_000 });
}

function mainPanes(page: Page): Locator {
  return page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true });
}

function explorer(page: Page): Locator {
  return page.getByTestId("workspace-explorer-sidebar");
}

function agentTabs(scope: Locator): Locator {
  return scope.locator('[data-testid^="workspace-tab-agent_"]');
}

function composerIn(scope: Locator): Locator {
  return scope.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true });
}

async function sendToMainChat(page: Page, text: string): Promise<void> {
  const composer = composerIn(mainPanes(page).first());
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

async function expectAsideChat(page: Page, input: { message: string; tabs: number }) {
  const chats = agentTabs(explorer(page));
  await expect(chats).toHaveCount(input.tabs, { timeout: 30_000 });
  await expect(chats.last()).toHaveAttribute("aria-selected", "true");
  await expect(
    explorer(page).getByTestId("user-message").getByText(input.message, { exact: true }),
  ).toBeVisible();
  await expect(composerIn(explorer(page))).toBeEditable();
}

/** Every visible tab chip, pane by pane, to compare the arrangement before and after. */
async function tabsByPane(page: Page): Promise<string[][]> {
  const scopes = [...(await mainPanes(page).all()), explorer(page)];
  return Promise.all(
    scopes.map((scope) =>
      scope
        .getByTestId("workspace-tabs-row")
        .locator('[data-testid^="workspace-tab-"]:not([data-testid^="workspace-tab-tooltip"])')
        .evaluateAll((chips) => chips.map((chip) => chip.getAttribute("data-testid") ?? "")),
    ),
  );
}

async function expectReviewLayout(page: Page, agentId: string): Promise<void> {
  await expect(mainPanes(page)).toHaveCount(2);
  const left = mainPanes(page).first();
  const right = mainPanes(page).last();
  await expect(left.getByTestId(`workspace-tab-agent_${agentId}`)).toBeVisible();

  const review = right.getByTestId(`${REVIEW_TAB}${agentId.length}_${agentId}`);
  await expect(review).toHaveAttribute("aria-selected", "true");
  await expect(right.getByText(`Reviewing ${AGENT_TITLE}`, { exact: true })).toBeVisible();
  await expect(right.getByTestId("workspace-tab-working_diff")).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(explorer(page).getByTestId(FINDINGS_TAB)).toBeVisible();

  const [leftBox, rightBox] = [await left.boundingBox(), await right.boundingBox()];
  if (!leftBox || !rightBox) throw new Error("Review layout panes have no bounds");
  expect(rightBox.x).toBeGreaterThan(leftBox.x);
  expect(rightBox.width / (leftBox.width + rightBox.width)).toBeCloseTo(0.4, 1);
}

async function openFileInFocusedPane(page: Page, name: string): Promise<void> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, name);
  await expect(mainPanes(page).getByTestId(`workspace-tab-file_${name}`)).toBeVisible();
}

async function expectOutline(page: Page, lines: string[]): Promise<void> {
  const outline = page.getByTestId("workspace-layout-outline");
  for (const line of lines) {
    await expect(outline.getByText(line, { exact: true })).toHaveCount(1);
  }
}

test("the workspace layout example arranges a wide workspace", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(undefined, async ({ agentId, workspaceId }) => {
    await page.setViewportSize(WIDE);
    await openAgentRoute(page, { workspaceId, agentId });
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("/aside opens the child agent's chat in the Explorer", async () => {
      await sendToMainChat(page, "/aside hey");
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);
    });

    await test.step("a second /aside adds a second tab", async () => {
      await sendToMainChat(page, "/aside again");
      await expectAsideChat(page, { message: "again", tabs: 2 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);
    });

    await test.step("Review layout splits the workspace, and running it again changes nothing", async () => {
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      const arranged = await tabsByPane(page);

      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      expect(await tabsByPane(page)).toEqual(arranged);
    });

    await test.step("the outline follows the focused file across split panes", async () => {
      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Show outline");
      await expectOutline(page, [NO_FILE]);

      await openFileInFocusedPane(page, "README.md");
      await explorer(page).getByTestId(OUTLINE_TAB).click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);

      await runWorkspaceActionFromCommandCenter(page, "Split pane right");
      await expect(mainPanes(page)).toHaveCount(3);
      await openFileInFocusedPane(page, "notes.md");
      await explorer(page).getByTestId(OUTLINE_TAB).click();
      await expectOutline(page, ["notes.md", "Notes", "Open questions"]);

      await mainPanes(page).getByTestId("workspace-tab-file_README.md").click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);
    });
  });
});

test("the workspace layout example opens over a phone's chat", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(promptMentioning(FILE_LINK), async ({ agentId, workspaceId }) => {
    await page.setViewportSize(COMPACT);
    await openAgentRoute(page, { workspaceId, agentId });
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("/aside opens the Explorer over the chat", async () => {
      await submitMessageWithButton(page, "/aside hey");
      await expectMobileExplorerVisible(page);
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);
      await expect(
        page.getByRole("button", { name: "Switch tabs (1 open)" }).filter({ visible: true }),
      ).toBeVisible();
    });

    await test.step("a file sheet updates the outline, and closing it restores it", async () => {
      await openMobileAgentSidebar(page);
      const commandCenter = await openCommandCenter(page);
      await commandCenter.getByTestId("command-center-input").fill("Show outline");
      await commandCenter.getByRole("button", { name: "Show outline", exact: true }).click();
      await expectMobileExplorerVisible(page);
      await expectOutline(page, [NO_FILE]);
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);

      await page.getByText(FILE_LINK, { exact: true }).first().click();
      await expect(sheet(page, "README.md")).toBeVisible();
      // The sheet covers the Explorer, so the outline can only be read, not seen.
      await expectOutline(page, ["README.md", "Guide", "Install"]);
      await closeSheet(page, "README.md");
      await expectOutline(page, [NO_FILE]);
    });
  });
});

test("a file a plugin opens in another workspace waits there on a phone", async ({ page }) => {
  test.setTimeout(180_000);
  await withTwoWorkspaces(async ({ first, second }) => {
    await page.setViewportSize(COMPACT);
    // Visiting the first workspace leaves its screen mounted behind the second.
    await openAgentRoute(page, first);
    await approveClientPluginsInUi(page, ["workspace-layout"]);
    await expect(composerIn(page.locator("body"))).toBeEditable({ timeout: 30_000 });
    await switchToWorkspace(page, second.workspaceId);

    await test.step("only the sheet of the workspace on screen is shown", async () => {
      await submitMessageWithButton(page, `/open-elsewhere ${first.workspaceId}`);
      await expect(sheet(page, "notes.md")).toBeVisible();
      await expectOneSheetOpen(page);
      await closeSheet(page, "notes.md");
      await expectNoSheetOpen(page);
    });

    await test.step("the other sheet is there when the user goes to its workspace", async () => {
      await switchToWorkspace(page, first.workspaceId);
      await expect(sheet(page, "README.md")).toBeVisible();
      await expectOneSheetOpen(page);
      await closeSheet(page, "README.md");
      await expectNoSheetOpen(page);
    });
  });
});

test("a panel turns hidden while another tab or workspace is on screen", async ({ page }) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), VISIBLE_ENTRY);
  const seed = (title: string) =>
    seedMockAgentWorkspace({
      repoPrefix: "plugin-workspace-layout-",
      title,
      repo: { files: REPO_FILES },
    });
  const first = await seed("First agent");
  const second = await seed("Second agent");
  const panel = page.getByTestId("panel-visible");
  try {
    await withPluginInstalled(example.directory, async () => {
      await page.setViewportSize(WIDE);
      await openAgentRoute(page, first);
      await approveClientPluginsInUi(page, ["workspace-layout"]);
      await runCommand(page, "Open visible panel");
      await expect(panel).toHaveText("visible");

      await test.step("another tab in its pane hides it", async () => {
        await mainPanes(page).getByTestId(`workspace-tab-agent_${first.agentId}`).click();
        await expect(panel).toHaveText("hidden");
        await mainPanes(page).getByTestId(VISIBLE_TAB).click();
        await expect(panel).toHaveText("visible");
      });

      await test.step("another workspace on screen hides it; coming back shows it", async () => {
        await selectWorkspaceInSidebar(page, second.workspaceId);
        await expect(panel).toHaveText("hidden");
        await expect(panel).toBeHidden();
        await selectWorkspaceInSidebar(page, first.workspaceId);
        await expect(panel).toHaveText("visible");
        await expect(panel).toBeVisible();
      });
    });
  } finally {
    await second.cleanup();
    await first.cleanup();
    await example.cleanup();
  }
});

const PARAMS_AND_IDENTITY_ENTRY = `import {
  type PluginClientContext,
  type PluginWorkspacePanelProps,
  useTabState,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";

const decisionParams = z.object({ decisionId: z.string() });
const decisionStateSchema = z.object({ note: z.string() });

function DecisionsPanel({
  params,
  revision,
  tab,
  theme,
}: PluginWorkspacePanelProps<z.infer<typeof decisionParams>>) {
  const [state, setState] = useTabState(tab, decisionStateSchema, { note: "initial" });
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>
        {\`decision:\${params.decisionId}|rev:\${revision}|state:\${state.note}\`}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => setState({ note: "pinned" })}
      >
        <Text style={{ color: theme.colors.foreground }}>Pin decision state</Text>
      </Pressable>
    </View>
  );
}

const prParams = z.object({
  prNumber: z.number(),
  commentId: z.string().optional(),
});

function PrPanel({
  workspaceId,
  params,
  revision,
  theme,
}: PluginWorkspacePanelProps<z.infer<typeof prParams>>) {
  const readBack = useWorkspaceLayout(workspaceId, (layout) => {
    const found = layout.tabs.find((entry) => entry.panelId === "workspace-layout/pr" && entry.params.prNumber === params.prNumber);
    return found ? JSON.stringify(found.params) : "missing";
  });
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>
        {\`pr:\${params.prNumber}|comment:\${params.commentId ?? "none"}|rev:\${revision}\`}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {\`readback:\${params.prNumber}:\${readBack}\`}
      </Text>
    </View>
  );
}

function StaticPanel({ theme }: PluginWorkspacePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text style={{ color: theme.colors.foreground }}>Static parameterless panel</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "decisions",
    title: "Decisions",
    icon: "ListChecks",
    locations: ["explorer"],
    params: decisionParams,
    Component: DecisionsPanel,
  });
  client.addWorkspacePanel({
    id: "pr",
    title: "PR",
    icon: "GitPullRequest",
    params: prParams,
    identity: (p) => String(p.prNumber),
    Component: PrPanel,
  });
  client.addWorkspacePanel({
    id: "static",
    title: "Static",
    icon: "Square",
    locations: ["workspace", "explorer"],
    Component: StaticPanel,
  });

  client.addCommandCenterItem({
    id: "open-decision-d1",
    title: "Open decision D1",
    icon: "ListChecks",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "decisions", params: { decisionId: "D1" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-decision-d2",
    title: "Open decision D2",
    icon: "ListChecks",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "decisions", params: { decisionId: "D2" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-1a",
    title: "Open PR 1 comment a",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 1, commentId: "a" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-2x",
    title: "Open PR 2 comment x",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 2, commentId: "x" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-1b",
    title: "Open PR 1 comment b",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 1, commentId: "b" } });
    },
  });

  return () => {};
}
`;

async function expectNewTabLauncherPanelAvailability(
  page: Page,
  input: { present: readonly string[]; absent: readonly string[] },
): Promise<void> {
  await mainPanes(page).first().getByTestId("workspace-new-tab-button").click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  for (const label of input.present) {
    await expect(menu.getByText(label, { exact: true })).toBeVisible();
  }
  for (const label of input.absent) {
    await expect(menu.getByText(label, { exact: true })).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
}

async function expectDecisionsPanel(
  page: Page,
  input: { tabs: number; decisionId: string; revision: number; stateNote: string },
): Promise<void> {
  await expect(
    explorer(page)
      .getByTestId("workspace-tabs-row")
      .getByRole("button", { name: "Decisions", exact: true }),
  ).toHaveCount(input.tabs);
  await expect(
    explorer(page).getByText(
      `decision:${input.decisionId}|rev:${input.revision}|state:${input.stateNote}`,
      { exact: true },
    ),
  ).toBeVisible();
}

async function pinDecisionState(page: Page): Promise<void> {
  await explorer(page).getByRole("button", { name: "Pin decision state" }).click();
}

async function expectPrPanel(
  page: Page,
  input: {
    tabs: number;
    prNumber: number;
    commentId: string;
    revision: number;
    persistedParams?: { prNumber: number; commentId: string };
  },
): Promise<void> {
  await expect(
    mainPanes(page)
      .first()
      .getByTestId("workspace-tabs-row")
      .getByRole("button", { name: "PR", exact: true }),
  ).toHaveCount(input.tabs);
  await expect(
    page.getByText(`pr:${input.prNumber}|comment:${input.commentId}|rev:${input.revision}`, {
      exact: true,
    }),
  ).toBeVisible();
  if (input.persistedParams) {
    await expect(
      page.getByText(`readback:${input.prNumber}:${JSON.stringify(input.persistedParams)}`, {
        exact: true,
      }),
    ).toBeVisible();
  }
}

test("reused Explorer panels and keyed workspace panels deliver params, identity, revision, and tab state", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), PARAMS_AND_IDENTITY_ENTRY);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-params-identity-",
    title: AGENT_TITLE,
    repo: { files: REPO_FILES },
  });
  try {
    await withPluginInstalled(example.directory, async () => {
      await page.setViewportSize(WIDE);
      await openAgentRoute(page, workspace);
      await approveClientPluginsInUi(page, ["workspace-layout"]);

      await test.step("parameterless launcher hides panels with required params and keeps parameterless ones", async () => {
        await expectNewTabLauncherPanelAvailability(page, {
          present: ["Static"],
          absent: ["PR", "Decisions"],
        });
      });

      await test.step("reused Explorer panel updates params in place, bumps revision, and preserves tab.state", async () => {
        await runCommand(page, "Open decision D1");
        await expectDecisionsPanel(page, {
          tabs: 1,
          decisionId: "D1",
          revision: 1,
          stateNote: "initial",
        });

        await pinDecisionState(page);
        await expectDecisionsPanel(page, {
          tabs: 1,
          decisionId: "D1",
          revision: 1,
          stateNote: "pinned",
        });

        await runCommand(page, "Open decision D2");
        await expectDecisionsPanel(page, {
          tabs: 1,
          decisionId: "D2",
          revision: 2,
          stateNote: "pinned",
        });
      });

      await test.step("keyed panel opens separate tabs per identity key and updates hint params on reveal", async () => {
        await runCommand(page, "Open PR 1 comment a");
        await expectPrPanel(page, { tabs: 1, prNumber: 1, commentId: "a", revision: 1 });

        await runCommand(page, "Open PR 2 comment x");
        await expectPrPanel(page, { tabs: 2, prNumber: 2, commentId: "x", revision: 1 });

        await runCommand(page, "Open PR 1 comment b");
        await expectPrPanel(page, {
          tabs: 2,
          prNumber: 1,
          commentId: "b",
          revision: 2,
          persistedParams: { prNumber: 1, commentId: "b" },
        });
      });
    });
  } finally {
    await workspace.cleanup();
    await example.cleanup();
  }
});

const MIN_WIDTH_ENTRY = `import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginFilePanelProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Text, View } from "react-native";

function WideWorkspacePanel({ theme }: PluginWorkspacePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>Wide workspace panel content</Text>
    </View>
  );
}

function WideAgentPanel({ theme, params }: PluginAgentPanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{\`Wide agent panel \${params.agentId}\`}</Text>
    </View>
  );
}

function WideSpecFilePanel({ theme, file }: PluginFilePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{\`Wide spec file \${file.name}\`}</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "wide-board",
    title: "Wide board",
    icon: "PanelsTopLeft",
    locations: ["explorer"],
    minWidth: 480,
    Component: WideWorkspacePanel,
  });
  client.addAgentPanel({
    id: "wide-review",
    title: "Wide review",
    icon: "Scan",
    locations: ["explorer"],
    minWidth: 520,
    Component: WideAgentPanel,
  });
  client.addFilePanel({
    id: "wide-spec",
    title: "Wide spec",
    icon: "FileText",
    files: { extensions: ["specfile"] },
    minWidth: 600,
    Component: WideSpecFilePanel,
  });

  client.addCommandCenterItem({
    id: "open-wide-board",
    title: "Open wide board",
    icon: "PanelsTopLeft",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "wide-board" }, { placement: { type: "explorer" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-wide-review",
    title: "Open wide review",
    icon: "Scan",
    context: "agent",
    onSelect({ workspaceLayout, agent }) {
      workspaceLayout.open(
        { panelId: "wide-review", params: { agentId: agent.id } },
        { placement: { type: "explorer" } },
      );
    },
  });
  client.addCommandCenterItem({
    id: "open-wide-spec",
    title: "Open wide spec",
    icon: "FileText",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open(
        { panelId: "paseo/file", params: { path: "sample.specfile" } },
        { placement: { type: "explorer" } },
      );
    },
  });
  return () => {};
}
`;

async function expectExplorerWidth(page: Page, expected: number): Promise<void> {
  await expect
    .poll(async () => (await explorer(page).boundingBox())?.width)
    .toBeCloseTo(expected, 0);
}

async function expectExplorerWidthAtMost(page: Page, max: number): Promise<void> {
  await expect
    .poll(async () => (await explorer(page).boundingBox())?.width)
    .toBeLessThanOrEqual(max);
}

async function dragExplorerHandle(page: Page, deltaX: number): Promise<void> {
  const handle = page
    .getByTestId("workspace-explorer-sidebar-resize-handle")
    .getByRole("separator");
  const bounds = await handle.boundingBox();
  if (!bounds) throw new Error("Explorer resize handle is missing");
  const startX = bounds.x + bounds.width / 2;
  const startY = bounds.y + Math.min(100, bounds.height / 2);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, startY, { steps: 10 });
  await page.mouse.up();
}

test("plugin panel minWidth widens desktop Explorer non-destructively, respects body minimum, and is ignored on compact", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), MIN_WIDTH_ENTRY);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-min-width-",
    title: AGENT_TITLE,
    repo: {
      files: [...REPO_FILES, { path: "sample.specfile", content: "spec v1\n" }],
    },
  });
  try {
    await withPluginInstalled(example.directory, async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await openAgentRoute(page, workspace);
      await approveClientPluginsInUi(page, ["workspace-layout"]);

      await test.step("workspace panel minWidth: 480 widens Explorer and restores 320px on Files", async () => {
        await runCommand(page, "Open wide board");
        await expect(
          explorer(page).getByText("Wide workspace panel content", { exact: true }),
        ).toBeVisible();
        await expectExplorerWidth(page, 480);

        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 320);
      });

      await test.step("agent panel minWidth: 520 and file panel minWidth: 600 widen Explorer and restore 320px", async () => {
        await runCommand(page, "Open wide review");
        await expect(
          explorer(page).getByText(`Wide agent panel ${workspace.agentId}`, { exact: true }),
        ).toBeVisible();
        await expectExplorerWidth(page, 520);

        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 320);

        await runCommand(page, "Open wide spec");
        await page.getByRole("button", { name: "Use", exact: true }).click();
        await expect(
          explorer(page).getByText("Wide spec file sample.specfile", { exact: true }),
        ).toBeVisible();
        await expectExplorerWidth(page, 600);

        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 320);
      });

      await test.step("live drag clamps at minWidth and preserves dragged wider width across tabs", async () => {
        await runCommand(page, "Open wide board");
        await expectExplorerWidth(page, 480);

        // Drag narrower -> clamps at 480 and does not overwrite default 320 on Files.
        await dragExplorerHandle(page, 120);
        await expectExplorerWidth(page, 480);
        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 320);

        // Drag wider to 560 -> persists 560 across Files, and minWidth: 600 still widens to 600.
        await runCommand(page, "Open wide board");
        await expectExplorerWidth(page, 480);
        await dragExplorerHandle(page, -80);
        await expectExplorerWidth(page, 560);
        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 560);
        await explorer(page)
          .getByTestId("workspace-tabs-row")
          .getByRole("button", { name: "sample.specfile", exact: true })
          .click();
        await expectExplorerWidth(page, 600);
        await explorer(page)
          .getByRole("button", { name: "Browse workspace files", exact: true })
          .click();
        await expectExplorerWidth(page, 560);
      });

      await test.step("narrow desktop viewport keeps at least 360px for the workspace body", async () => {
        await explorer(page)
          .getByTestId("workspace-tabs-row")
          .getByRole("button", { name: "sample.specfile", exact: true })
          .click();
        await expectExplorerWidth(page, 600);

        await page.setViewportSize({ width: 750, height: 900 });
        await expectExplorerWidthAtMost(page, 390);
        const mainBox = await mainPanes(page).first().boundingBox();
        expect(mainBox?.width ?? 0).toBeGreaterThanOrEqual(360);
      });

      await test.step("compact/mobile viewport ignores minWidth and renders full-width Explorer overlay", async () => {
        await page.setViewportSize(COMPACT);
        await expect(page.getByTestId("compact-shell")).toBeVisible();
        await expectMobileExplorerHidden(page);
        await page
          .getByTestId("workspace-explorer-toggle")
          .filter({ visible: true })
          .first()
          .click();
        await expectMobileExplorerVisible(page);
        await explorer(page)
          .getByTestId("workspace-tabs-row")
          .getByRole("button", { name: "Wide board", exact: true })
          .click();
        await expect(
          explorer(page).getByText("Wide workspace panel content", { exact: true }),
        ).toBeVisible();
        await expectExplorerWidth(page, COMPACT.width);
        await closeMobileExplorer(page);
        await expectMobileExplorerHidden(page);
      });
    });
  } finally {
    await workspace.cleanup();
    await example.cleanup();
  }
});
