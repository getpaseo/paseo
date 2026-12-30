import { expect, test } from "../support/fixtures";
import {
  attachFileFromMenu,
  expectAttachmentPill,
  openImageLightbox,
  submitMessage,
} from "../support/helpers/composer";
import {
  expectImageLoaded,
  readSavedUpload,
  scopeMembersToSharedChat,
  sendImageAsOwner,
  sentMessage,
} from "../support/helpers/scoped-members";
import { joinSharedChat, startSharedHost } from "../support/helpers/shared-host-chat";
import { runCleanups } from "../support/helpers/sidebar-views";

const IMAGE_WIDTH = 3;
/** A 3x1 PNG, a width nothing else in the app has. */
const PHOTO = {
  name: "photo.png",
  mimeType: "image/png",
  buffer: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAIAAACUgoPjAAAADUlEQVR4nGP4z8AAQQAR+AL+4+XvtgAAAABJRU5ErkJggg==",
    "base64",
  ),
};
const PDF = {
  name: "brief.pdf",
  mimeType: "application/pdf",
  buffer: Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"),
};

// Attachments are saved outside the directory these members are limited to.
test.describe("Attachments for members limited to one directory", () => {
  test.describe.configure({ timeout: 120_000 });

  test("a member who can write sends a PDF", async ({ page }) => {
    const host = await startSharedHost("scoped-writer", "Ana");
    const cleanups = [() => host.close()];
    try {
      const scope = await scopeMembersToSharedChat(host);
      cleanups.push(() => scope.remove());
      await joinSharedChat(page, host, "Ben");

      await attachFileFromMenu(page, PDF);
      await expectAttachmentPill(page, "composer-file-attachment-pill");
      await submitMessage(page, "Read the brief");

      await expect(sentMessage(page, "Read the brief")).toContainText(PDF.name);
      expect(await readSavedUpload(host, PDF.name)).toEqual(PDF.buffer);
      await expect(page.getByTestId("assistant-message").first()).toBeVisible({ timeout: 30_000 });
    } finally {
      await runCleanups(cleanups);
    }
  });

  test("a member who can only read sees the images already in the chat", async ({ page }) => {
    const host = await startSharedHost("scoped-reader", "Ana");
    const cleanups = [() => host.close()];
    try {
      const scope = await scopeMembersToSharedChat(host, { readOnly: ["Cleo"] });
      cleanups.push(() => scope.remove());
      await sendImageAsOwner(host, "Look at this photo", PHOTO);
      await joinSharedChat(page, host, "Cleo");

      const message = sentMessage(page, "Look at this photo");
      await expectImageLoaded(message, IMAGE_WIDTH);
      await openImageLightbox(page);
      await expectImageLoaded(page.getByTestId("attachment-lightbox"), IMAGE_WIDTH);
    } finally {
      await runCleanups(cleanups);
    }
  });
});
