import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { byTestId, isDisabled, mountWithHost, queryTestId } from "@/test/mount-with-host";
import { createDeferred } from "@/test-utils/deferred";
import { HostToolsPage } from "./host-page";

const DEFAULT_PROMPT = "Default system prompt";

const CONFIG: MutableDaemonConfig = {
  relay: { enabled: false },
  mcp: { injectIntoAgents: true },
  browserTools: { enabled: false },
  providers: {},
  metadataGeneration: { providers: [] },
  autoArchiveAfterMerge: false,
  enableTerminalAgentHooks: false,
  appendSystemPrompt: "Keep replies short.",
  defaultSystemPrompt: false,
};

async function openToolsSettings(input: {
  features?: ServerInfoStatusPayload["features"];
  patchDaemonConfig?: DaemonClient["patchDaemonConfig"];
  /** A first config read still on its way, for a host whose config is not cached yet. */
  firstRead?: Promise<MutableDaemonConfig>;
}) {
  const serverId = "srv-default-prompt";
  const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
    input.patchDaemonConfig ??
      (async (patch) => ({
        requestId: "patch-1",
        config: { ...CONFIG, defaultSystemPrompt: patch.defaultSystemPrompt },
      })),
  );
  const { connection } = await mountWithHost({
    serverId,
    features: input.features ?? { daemonToolsConfig: true, defaultSystemPrompt: true },
    initialConfig: input.firstRead ? undefined : CONFIG,
    answers: {
      getDaemonConfig: async () => ({
        requestId: "cfg-1",
        config: (await input.firstRead) ?? CONFIG,
      }),
      patchDaemonConfig,
    },
    element: <HostToolsPage serverId={serverId} />,
  });
  await expect.poll(() => queryTestId("host-page-append-system-prompt-card")).not.toBeNull();
  return { connection, patchDaemonConfig };
}

function defaultPromptSwitch(): HTMLElement | null {
  return document.querySelector(`[role="switch"][aria-label="${DEFAULT_PROMPT}"]`);
}

async function pressDefaultPromptSwitch() {
  const element = defaultPromptSwitch();
  if (!element) throw new Error("Missing the Default system prompt switch");
  await act(async () => {
    element.click();
  });
}

describe("Settings' Default system prompt switch", () => {
  it("sits above System prompt and saves only itself", async () => {
    const { patchDaemonConfig } = await openToolsSettings({});
    const element = defaultPromptSwitch();
    if (!element) throw new Error("Missing the Default system prompt switch");

    const position = element.compareDocumentPosition(
      byTestId("host-page-append-system-prompt-card"),
    );
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(element.getAttribute("aria-checked")).toBe("false");

    await pressDefaultPromptSwitch();

    await expect.poll(() => defaultPromptSwitch()?.getAttribute("aria-checked")).toBe("true");
    expect(patchDaemonConfig.mock.calls).toEqual([[{ defaultSystemPrompt: true }]]);
  });

  it("shows no switch position until the host's config arrives", async () => {
    const firstRead = createDeferred<MutableDaemonConfig>();
    await openToolsSettings({ firstRead: firstRead.promise });

    expect(document.body.textContent).toContain(DEFAULT_PROMPT);
    expect(defaultPromptSwitch()).toBeNull();

    await act(async () => {
      firstRead.resolve({ ...CONFIG, defaultSystemPrompt: true });
    });

    await expect.poll(() => defaultPromptSwitch()?.getAttribute("aria-checked")).toBe("true");
  });

  it("is hidden on a host without it", async () => {
    await openToolsSettings({ features: { daemonToolsConfig: true } });

    expect(defaultPromptSwitch()).toBeNull();
  });

  it("is disabled while the host is disconnected", async () => {
    const { connection, patchDaemonConfig } = await openToolsSettings({});

    await act(async () => {
      connection.disconnect();
    });

    await expect.poll(() => queryTestId("host-connection-error")).not.toBeNull();
    const element = defaultPromptSwitch();
    if (!element) throw new Error("Missing the Default system prompt switch");
    expect(isDisabled(element)).toBe(true);
    await pressDefaultPromptSwitch();
    expect(patchDaemonConfig).not.toHaveBeenCalled();
  });

  it("shows why a change did not save", async () => {
    await openToolsSettings({
      patchDaemonConfig: async () => {
        throw new Error("disk full");
      },
    });

    await pressDefaultPromptSwitch();

    await expect
      .poll(() => document.querySelector('[role="alert"]')?.textContent)
      .toBe("disk full");
    expect(defaultPromptSwitch()?.getAttribute("aria-checked")).toBe("false");
  });
});
