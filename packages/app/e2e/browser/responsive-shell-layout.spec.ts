import { test } from "../support/fixtures";
import {
  composerLocator,
  expectComposerDraft,
  expectComposerVisible,
} from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import {
  capturePersistentShellNodes,
  openPortraitExplorerAndVerifySingleFrame,
  openPortraitWorkspace,
  resizeViewportAndExpectSingleFrameGeometry,
} from "../support/helpers/responsive-shell";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  ensureExplorerSidebar,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

test.describe("Single-frame responsive shell layout", () => {
  test("800px portrait Explorer toggle lands directly at 320px without narrow jump or tab-rail ping-pong (#9465)", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "responsive-explorer-800-" });
    try {
      await openPortraitWorkspace(page, workspace.workspaceId);
      await openPortraitExplorerAndVerifySingleFrame(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("480 <-> 800 <-> 1280px resizes preserve LeftSidebar and composer DOM identity with single-frame geometry", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "responsive-resize-identity-" });
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await ensureExplorerSidebar(page);
      await clickNewChat(page);
      await expectComposerVisible(page);

      const draftText = "Phase 3 single-frame persistent draft";
      await composerLocator(page).fill(draftText);
      await expectComposerDraft(page, draftText);
      const persistentNodes = await capturePersistentShellNodes(page);

      await resizeViewportAndExpectSingleFrameGeometry(page, {
        viewport: { width: 800, height: 1280 },
        expected: {
          leadingPosition: "absolute",
          mainWidth: 480,
          explorerWidth: 320,
          desktopTabRailVisible: false,
        },
      });

      await resizeViewportAndExpectSingleFrameGeometry(page, {
        viewport: { width: 480, height: 800 },
        shellTestId: "compact-shell",
        expected: {
          leadingPosition: "absolute",
          leadingWidth: 0,
          mainWidth: 480,
          explorerWidth: 0,
        },
      });

      await resizeViewportAndExpectSingleFrameGeometry(page, {
        viewport: { width: 1280, height: 800 },
        shellTestId: "wide-shell",
        expected: {
          leadingPosition: "relative",
          leadingWidth: 320,
          mainWidth: 640,
          explorerWidth: 320,
          desktopTabRailVisible: true,
        },
      });

      await persistentNodes.expectUnchanged(page);
      await expectComposerDraft(page, draftText);
    } finally {
      await workspace.cleanup();
    }
  });
});
