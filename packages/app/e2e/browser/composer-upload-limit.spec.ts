import { expect, test } from "../support/fixtures";
import {
  dropFileOnComposer,
  expectComposerFileTooLarge,
  expectComposerVisible,
  openComposerFileChooser,
} from "../support/helpers/composer";
import { setDaemonUploadLimit } from "../support/helpers/daemon-config";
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
  const workspace = await withWorkspace({ prefix: "composer-upload-limit-" });
  await workspace.navigateTo();
  await clickNewChat(page);
  await expectComposerVisible(page);

  const picker = await openComposerFileChooser(page);
  await setDaemonUploadLimit(2);

  const file = { name: "picked.txt", mimeType: "text/plain", buffer: Buffer.from("abc") };
  // A fresh drop confirms this composer received the new cap while the picker was open.
  await dropFileOnComposer(page, { ...file, name: "dropped.txt" });
  await expectComposerFileTooLarge(page, "dropped.txt", "2 B");

  await picker.setFiles(file);
  await expectComposerFileTooLarge(page, "picked.txt", "2 B");
  await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
});
