import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "../support/fixtures";
import {
  dropFileOnComposer,
  expectComposerVisible,
  openAttachmentMenu,
} from "../support/helpers/composer";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { clickNewChat } from "../support/helpers/launcher";

const daemonConfig = {
  version: 1,
  daemon: { uploads: { maxFileBytes: 32 }, usage: { enabled: false } },
};
test.use({ e2eDaemonConfig: daemonConfig });

test("an open composer file picker uses the reloaded upload limit", async ({
  page,
  withWorkspace,
}) => {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome) throw new Error("Missing isolated daemon home");
  const workspace = await withWorkspace({ prefix: "composer-upload-limit-" });
  await workspace.navigateTo();
  await clickNewChat(page);
  await expectComposerVisible(page);

  await openAttachmentMenu(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Upload file", exact: true }).click();
  const picker = await chooser;

  const client = await connectDaemonClient<DaemonClient>({
    clientIdPrefix: "composer-upload-limit",
  });
  try {
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        ...daemonConfig,
        daemon: { ...daemonConfig.daemon, uploads: { maxFileBytes: 2 } },
      }),
    );
    expect((await client.reloadDaemonConfig()).appliedPaths).toContain("daemon.uploads");

    const file = { name: "picked.txt", mimeType: "text/plain", buffer: Buffer.from("abc") };
    // A fresh drop confirms this composer received the new cap while the picker was open.
    await dropFileOnComposer(page, { ...file, name: "dropped.txt" });
    await expect(
      page.getByText("dropped.txt is too large (max 2 B)", { exact: true }),
    ).toBeVisible();

    await picker.setFiles(file);
    await expect(
      page.getByText("picked.txt is too large (max 2 B)", { exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
  } finally {
    await client.close();
  }
});
