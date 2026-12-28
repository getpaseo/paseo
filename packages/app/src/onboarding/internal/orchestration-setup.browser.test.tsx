import { act, useCallback, useState } from "react";
import { Text } from "react-native";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { byTestId, mountWithHost, queryTestId } from "@/test/mount-with-host";
import { useOrchestrationSetup } from "./orchestration-setup";
import { OrchestrationStep } from "./steps/orchestration-step";

const CURRENT_HOST = { daemonToolsConfig: true, defaultSystemPrompt: true };
const OLDER_HOST = { daemonToolsConfig: true };
const DEFAULT_PROMPT = "Default system prompt";

function makeConfig(input: {
  toolsEnabled: boolean;
  defaultSystemPrompt?: boolean;
}): MutableDaemonConfig {
  return {
    relay: { enabled: false },
    mcp: { injectIntoAgents: input.toolsEnabled },
    tools: {
      enabled: input.toolsEnabled,
      groups: { orchestration: true, schedules: true, changeRequests: true, browser: false },
    },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    defaultSystemPrompt: input.defaultSystemPrompt,
  };
}

/** The Orchestration step with a Continue button that reports whether the step would advance. */
function OrchestrationHarness({ serverId }: { serverId: string }) {
  const setup = useOrchestrationSetup(serverId);
  const [outcome, setOutcome] = useState("waiting");
  const handleContinue = useCallback(() => {
    void setup.apply().then((done) => setOutcome(done ? "advance" : "stay"));
  }, [setup]);
  return (
    <>
      <OrchestrationStep setup={setup} />
      <Button onPress={handleContinue} testID="continue">
        Continue
      </Button>
      <Text testID="outcome">{outcome}</Text>
    </>
  );
}

async function openOrchestrationStep(input: {
  features?: ServerInfoStatusPayload["features"];
  config: MutableDaemonConfig;
  patchDaemonConfig?: DaemonClient["patchDaemonConfig"];
}) {
  const serverId = "srv-orchestration";
  const patchDaemonConfig = vi.fn<DaemonClient["patchDaemonConfig"]>(
    input.patchDaemonConfig ?? (async () => ({ requestId: "patch-1", config: input.config })),
  );
  await mountWithHost({
    serverId,
    features: input.features ?? CURRENT_HOST,
    initialConfig: input.config,
    answers: {
      getDaemonConfig: async () => ({ requestId: "cfg-1", config: input.config }),
      patchDaemonConfig,
    },
    element: <OrchestrationHarness serverId={serverId} />,
  });
  return { patchDaemonConfig };
}

function defaultPromptSwitch(): HTMLElement | null {
  return document.querySelector(`[role="switch"][aria-label="${DEFAULT_PROMPT}"]`);
}

async function press(element: HTMLElement | null) {
  if (!element) throw new Error("Nothing to press");
  await act(async () => {
    element.click();
  });
}

async function pressContinue() {
  await press(byTestId("continue"));
}

async function expectOutcome(outcome: "advance" | "stay") {
  await expect.poll(() => byTestId("outcome").textContent).toBe(outcome);
}

describe("setup's Default system prompt switch", () => {
  it("starts on below Enable tools and leaves the host alone until Continue", async () => {
    const { patchDaemonConfig } = await openOrchestrationStep({
      config: makeConfig({ toolsEnabled: true, defaultSystemPrompt: false }),
    });

    await expect.poll(() => defaultPromptSwitch()?.getAttribute("aria-checked")).toBe("true");
    const labels = Array.from(document.querySelectorAll('[role="switch"]')).map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(labels).toContain("Enable tools");
    expect(labels[labels.indexOf("Enable tools") + 1]).toBe(DEFAULT_PROMPT);
    expect(patchDaemonConfig).not.toHaveBeenCalled();
  });

  it("is saved in one patch with Enable tools on Continue", async () => {
    const { patchDaemonConfig } = await openOrchestrationStep({
      config: makeConfig({ toolsEnabled: false, defaultSystemPrompt: false }),
    });

    await pressContinue();

    await expectOutcome("advance");
    expect(patchDaemonConfig.mock.calls).toEqual([
      [{ tools: { enabled: true }, defaultSystemPrompt: true }],
    ]);
  });

  it("writes nothing when switched off on a host that has it off", async () => {
    const { patchDaemonConfig } = await openOrchestrationStep({
      config: makeConfig({ toolsEnabled: true, defaultSystemPrompt: false }),
    });

    await press(defaultPromptSwitch());
    expect(defaultPromptSwitch()?.getAttribute("aria-checked")).toBe("false");
    await pressContinue();

    await expectOutcome("advance");
    expect(patchDaemonConfig).not.toHaveBeenCalled();
  });

  it("turns the host's prompt off when switched off on a host that has it on", async () => {
    const { patchDaemonConfig } = await openOrchestrationStep({
      config: makeConfig({ toolsEnabled: true, defaultSystemPrompt: true }),
    });

    await press(defaultPromptSwitch());
    await pressContinue();

    await expectOutcome("advance");
    expect(patchDaemonConfig.mock.calls).toEqual([[{ defaultSystemPrompt: false }]]);
  });

  it("is hidden and never written on a host without it", async () => {
    const { patchDaemonConfig } = await openOrchestrationStep({
      features: OLDER_HOST,
      config: makeConfig({ toolsEnabled: false }),
    });

    await expect.poll(() => document.querySelector('[role="switch"]')).not.toBeNull();
    expect(defaultPromptSwitch()).toBeNull();
    await pressContinue();

    await expectOutcome("advance");
    expect(patchDaemonConfig.mock.calls).toEqual([[{ tools: { enabled: true } }]]);
  });

  it("shows the failure and stays on the step when the host refuses the patch", async () => {
    await openOrchestrationStep({
      config: makeConfig({ toolsEnabled: true, defaultSystemPrompt: false }),
      patchDaemonConfig: async () => {
        throw new Error("disk full");
      },
    });

    await pressContinue();

    await expectOutcome("stay");
    await expect
      .poll(() => queryTestId("app-toast")?.textContent)
      .toContain("Unable to update tools.");
  });
});
