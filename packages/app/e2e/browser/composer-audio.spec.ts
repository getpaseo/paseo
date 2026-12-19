import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { openAttachmentMenu, submitMessage } from "../support/helpers/composer";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";

// The fixture's catalog has a model that hears audio and one that does not, and its reply names
// the localAudio files a turn received.
test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: {
        codex: {
          enabled: true,
          command: [process.execPath, path.resolve("e2e/fixtures/audio-codex.mjs")],
        },
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
        omp: { enabled: false },
      },
    },
  },
});

const AUDIO_MODEL = "gpt-audio-test";
const TEXT_MODEL = "gpt-text-test";

/** A 0.1 second silent 8 kHz mono WAV. */
function silentWav(): Buffer {
  const samples = 800;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2)]);
}

const VOICE_NOTE = { name: "voice-note.wav", mimeType: "audio/wav", buffer: silentWav() };

async function switchAgentModel(agentId: string, modelId: string): Promise<void> {
  const client = await connectDaemonClient<
    Pick<DaemonClient, "setAgentModel" | "close" | "connect">
  >({ clientIdPrefix: "composer-audio-model" });
  try {
    await client.setAgentModel(agentId, modelId);
  } finally {
    await client.close();
  }
}

/** Waits out the menu's fade-in, so a screenshot shows it as the user sees it. */
async function expectAttachmentMenuSettled(page: Page): Promise<void> {
  await expect(page.getByTestId("message-input-attachment-menu")).toHaveCSS("opacity", "1");
}

async function closeAttachmentMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("message-input-attachment-menu")).toHaveCount(0);
}

test("audio reaches a model that hears it and is not offered for one that does not", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 850 });
  const workspace = await seedWorkspace({ repoPrefix: "composer-audio-" });
  try {
    const agent = await workspace.client.createAgent({
      provider: "codex",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Audio input",
      model: AUDIO_MODEL,
      modeId: "full-access",
    });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });

    await openAttachmentMenu(page);
    const addAudio = page.getByRole("menuitem", { name: "Add audio", exact: true });
    await expect(addAudio).toBeVisible({ timeout: 30_000 });
    await expectAttachmentMenuSettled(page);
    await page.screenshot({ path: testInfo.outputPath("menu-with-audio.png") });
    const chooserPromise = page.waitForEvent("filechooser");
    await addAudio.click();
    const chooser = await chooserPromise;
    expect(await chooser.element().getAttribute("accept")).toBe("audio/*");
    await chooser.setFiles(VOICE_NOTE);

    const pill = page.getByTestId("composer-audio-attachment-pill");
    await expect(pill).toContainText(VOICE_NOTE.name);
    await expect(pill).toContainText("Audio · WAV");
    await page.screenshot({ path: testInfo.outputPath("composer-audio-chip.png") });

    await submitMessage(page, "What word did the audio say?");
    await expect(page.getByText("Heard audio: .wav", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    const sent = page.getByTestId("user-message").filter({ hasText: "What word did" });
    await expect(sent).toContainText(VOICE_NOTE.name);
    await expect(page.getByTestId("composer-audio-attachment-pill")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("sent-audio-message.png") });

    await switchAgentModel(agent.id, TEXT_MODEL);
    await expect(
      page
        .getByRole("button", { name: /GPT Text Test/ })
        .filter({ visible: true })
        .first(),
    ).toBeVisible({ timeout: 30_000 });
    await openAttachmentMenu(page);
    await expect(page.getByRole("menuitem", { name: "Upload file", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Add audio", exact: true })).toHaveCount(0);
    await expectAttachmentMenuSettled(page);
    await page.screenshot({ path: testInfo.outputPath("menu-without-audio.png") });
    await closeAttachmentMenu(page);
  } finally {
    await workspace.cleanup();
  }
});
