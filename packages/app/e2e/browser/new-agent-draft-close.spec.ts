import { expect, test, type Page } from "../support/fixtures";
import { expectComposerDraft, fillComposerDraft } from "../support/helpers/composer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { waitForDraftComposer } from "../support/helpers/command-center-agent-controls";
import { seedWorkspace } from "../support/helpers/seed-client";

const openText = "Keep this open New Agent draft";
const orphanText = "Unreachable draft from an earlier version";
const existingAgentText = "Keep this archived conversation draft";

async function openDraftTab(page: Page): Promise<void> {
  await runWorkspaceActionFromCommandCenter(page, "New agent");
  await waitForDraftComposer(page);
}

async function persistedDraftTexts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const drafts = JSON.parse(localStorage.getItem("paseo-drafts") ?? "{}").state?.drafts ?? {};
    return Object.values(drafts).map(
      (record) => (record as { input: { text: string } }).input.text,
    );
  });
}

async function seedOrphanBeforeUpgrade(page: Page): Promise<void> {
  await page.evaluate(
    ({ orphan, archived }) => {
      const makeDraft = (text: string) => ({
        input: { text, attachments: [] },
        lifecycle: "active",
        updatedAt: Date.now(),
        version: 1,
      });
      const envelope = JSON.parse(localStorage.getItem("paseo-drafts") ?? "{}");
      envelope.state.drafts["draft:old-server:previously-closed-tab"] = makeDraft(orphan);
      envelope.state.drafts["agent:old-server:archived-agent"] = makeDraft(archived);
      localStorage.setItem("paseo-drafts", JSON.stringify(envelope));
      localStorage.removeItem("paseo:orphaned-workspace-drafts-swept");
      const nonce = localStorage.getItem("@paseo:e2e-seed-nonce");
      if (nonce) localStorage.setItem("@paseo:e2e-disable-default-seed-once", nonce);
    },
    { orphan: orphanText, archived: existingAgentText },
  );
}

async function closeDraftWithShortcut(page: Page, answer: "cancel" | "discard"): Promise<void> {
  const prompt = page.waitForEvent("dialog");
  const shortcut = page.keyboard.press("Alt+Shift+w");
  const dialog = await prompt;
  expect(dialog.message()).toContain("Unsaved changes");
  if (answer === "cancel") await dialog.dismiss();
  else await dialog.accept();
  await shortcut;
}

test("keeps open New Agent drafts through upgrade and confirms before discarding them", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "discard-new-agent-draft-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    await openDraftTab(page);
    await fillComposerDraft(page, openText);
    await expect.poll(() => persistedDraftTexts(page)).toContain(openText);
    await seedOrphanBeforeUpgrade(page);

    await page.reload();
    await expectComposerDraft(page, openText);
    await expect.poll(() => persistedDraftTexts(page)).not.toContain(orphanText);
    await expect.poll(() => persistedDraftTexts(page)).toContain(existingAgentText);

    await closeDraftWithShortcut(page, "cancel");
    await expectComposerDraft(page, openText);

    await closeDraftWithShortcut(page, "discard");
    await expect.poll(() => persistedDraftTexts(page)).not.toContain(openText);
    await openDraftTab(page);
    await expectComposerDraft(page, "");
  } finally {
    await workspace.cleanup();
  }
});
