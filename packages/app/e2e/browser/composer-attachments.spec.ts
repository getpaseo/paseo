import { expect, test } from "../support/fixtures";
import { withAttachmentSourceFixture } from "../support/helpers/attachment-source";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";

test.describe("Composer attachments", () => {
  test("New Agent offers an attachment source shortcut with a default result", async ({
    page,
  }, info) => {
    await withAttachmentSourceFixture(page, info, async (context) => {
      await context.openShortcut();
      await context.expectPickerLabels("desktop");
      await context.attachDefaultResult("desktop");
      await context.expectAttachmentInDraft();
    });
  });

  test("compact agent attachment picker keeps the workspace and source host visible", async ({
    page,
  }, info) => {
    await withAttachmentSourceFixture(page, info, async (context) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await context.openShortcut();
      await context.expectPickerLabels("compact");
      await context.attachDefaultResult("compact");
    });
  });

  test("failed attachment source setup releases its workspace", async ({ page }, info) => {
    await expect(
      withAttachmentSourceFixture(page, info, async () => {}, {
        fixtureName: "missing-attachment-source",
      }),
    ).rejects.toThrow();
  });

  test("failed attachment source startup removes its configured plugin", async ({ page }, info) => {
    const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    try {
      const before = (await client.getDaemonConfig()).config;
      await expect(
        withAttachmentSourceFixture(page, info, async () => {}, {
          fixtureName: "attachment-source-failed-startup",
        }),
      ).rejects.toThrow("Intentional attachment source startup failure");
      const after = (await client.getDaemonConfig()).config;
      expect(after.plugins?.["test-attachment-source"]).toBeUndefined();
      expect(after.pluginsEnabled).toBe(before.pluginsEnabled);
    } finally {
      await client.close();
    }
  });
});
