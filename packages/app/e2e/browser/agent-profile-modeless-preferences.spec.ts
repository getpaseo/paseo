import { expect, test, type Page } from "../support/fixtures";
import path from "node:path";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { SessionOutboundMessage, WorkspaceCreateRequest } from "@getpaseo/protocol/messages";
import { expandProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import type { FormPreferences } from "@/create-agent-preferences/preferences";
import {
  applyProfileFromPicker,
  drillIntoProvider,
  expectComposerMode,
  expectComposerModel,
  openModelPicker,
  seedAgentProfiles,
  seedModelProvider,
} from "../support/helpers/agent-profiles";
import { gotoAppShell } from "../support/helpers/app";
import { captureWorkspaceAgentRequest } from "../support/helpers/creation";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import {
  loadSessionMessageReaders,
  openGlobalNewWorkspaceComposer,
  selectNewWorkspaceProject,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { createWsFrameAssembler, sendWsFrames } from "../support/helpers/ws-frames";

const CREATE_AGENT_PREFERENCES_KEY = "@paseo:create-agent-preferences";
const MODELESS_PROVIDER = "modeless-profile-e2e";
const MODELESS_MODEL = "pi-profile-model";

async function seedPoisonedModelessPreference(page: Page): Promise<void> {
  await page.addInitScript(
    ({ preferencesKey, provider, model }) => {
      localStorage.setItem(
        preferencesKey,
        JSON.stringify({
          provider,
          providerPreferences: {
            [provider]: { model, mode: "full-access" },
            mock: { model: "ten-second-stream", mode: "load-test" },
          },
        } satisfies FormPreferences),
      );
    },
    {
      preferencesKey: CREATE_AGENT_PREFERENCES_KEY,
      provider: MODELESS_PROVIDER,
      model: MODELESS_MODEL,
    },
  );
}

async function readProviderModePreference(page: Page, provider: string): Promise<unknown> {
  return page.evaluate(
    ({ preferencesKey, providerId }) => {
      const raw = localStorage.getItem(preferencesKey);
      if (!raw) return null;
      const preferences = JSON.parse(raw) as FormPreferences;
      return preferences.providerPreferences?.[providerId]?.mode ?? null;
    },
    { preferencesKey: CREATE_AGENT_PREFERENCES_KEY, providerId: provider },
  );
}

async function readProviderFeaturePreferences(page: Page, provider: string): Promise<unknown> {
  return page.evaluate(
    ({ preferencesKey, providerId }) => {
      const raw = localStorage.getItem(preferencesKey);
      if (!raw) return null;
      const preferences = JSON.parse(raw) as FormPreferences;
      return preferences.providerPreferences?.[providerId]?.options ?? null;
    },
    { preferencesKey: CREATE_AGENT_PREFERENCES_KEY, providerId: provider },
  );
}

type ProviderSnapshotPayload =
  | Extract<SessionOutboundMessage, { type: "get_providers_snapshot_response" }>["payload"]
  | Extract<SessionOutboundMessage, { type: "providers_snapshot_update" }>["payload"];

function expandSnapshotEntries(payload: ProviderSnapshotPayload): ProviderSnapshotEntry[] {
  if (Array.isArray(payload.entries) && payload.entries.length > 0) {
    return payload.entries;
  }
  if (payload.compactSnapshot) {
    return expandProviderSnapshot(payload.compactSnapshot);
  }
  return [];
}

/**
 * Holds a single provider in `loading` for selected workspace directories while letting all other
 * providers settle normally, and captures blocked `workspace.create.request` payloads so the test
 * can release readiness on cue.
 */
async function installDelayedProviderGate(
  page: Page,
  input: { providerId: string; heldCwds: ReadonlySet<string> },
) {
  const frames = await loadSessionMessageReaders();
  type AgentIntent = NonNullable<WorkspaceCreateRequest["agent"]>;
  const heldCwds = new Set(input.heldCwds);
  const entriesByHash = new Map<string, ProviderSnapshotEntry[]>();
  const savedReadyByCwd = new Map<
    string,
    {
      browser: Parameters<Parameters<Page["routeWebSocket"]>[1]>[0];
      payload: {
        cwd: string;
        generatedAt: string;
        entries: ProviderSnapshotEntry[];
      };
    }
  >();
  const capturedRequests: AgentIntent[] = [];
  let requestWaiter: ((agent: AgentIntent) => void) | null = null;

  function resolveEntries(payload: ProviderSnapshotPayload): ProviderSnapshotEntry[] {
    const expanded = expandSnapshotEntries(payload);
    if (expanded.length > 0) {
      if (payload.snapshotHash) {
        entriesByHash.set(payload.snapshotHash, expanded);
      }
      return expanded;
    }
    if (payload.snapshotHash) {
      return entriesByHash.get(payload.snapshotHash) ?? [];
    }
    return [];
  }

  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    const assembleServerFrame = createWsFrameAssembler();
    browser.onMessage((frame) => {
      const message = frames.client(frame);
      if (message?.type === "workspace.create.request" && message.agent) {
        if (requestWaiter) {
          const resolve = requestWaiter;
          requestWaiter = null;
          resolve(message.agent);
        } else {
          capturedRequests.push(message.agent);
        }
        return;
      }
      server.send(frame);
    });
    server.onMessage((frame) => {
      const assembled = assembleServerFrame(frame);
      if (!assembled) return;
      if (!assembled.text) {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      let envelope: { type?: string; message?: SessionOutboundMessage } | null = null;
      try {
        envelope = JSON.parse(assembled.text) as {
          type?: string;
          message?: SessionOutboundMessage;
        };
      } catch {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      const message = envelope?.message;
      if (
        message?.type !== "get_providers_snapshot_response" &&
        message?.type !== "providers_snapshot_update"
      ) {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      const resolvedEntries = resolveEntries(message.payload);
      const cwd = message.payload.cwd;
      if (typeof cwd !== "string" || !heldCwds.has(cwd)) {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      if (resolvedEntries.length === 0) {
        // Hash-only announcement before we saw its body; let the client fetch the full snapshot.
        sendWsFrames(browser, assembled.frames);
        return;
      }
      if (
        resolvedEntries.some(
          (entry) => entry.provider === input.providerId && entry.status === "ready",
        )
      ) {
        savedReadyByCwd.set(cwd, {
          browser,
          payload: {
            cwd,
            generatedAt: message.payload.generatedAt,
            entries: structuredClone(resolvedEntries),
          },
        });
      }
      const loadingEntries = resolvedEntries.map((entry) =>
        entry.provider === input.providerId
          ? {
              provider: entry.provider,
              label: entry.label,
              status: "loading" as const,
              enabled: true,
            }
          : entry,
      );
      const nextPayload =
        message.type === "get_providers_snapshot_response"
          ? {
              cwd,
              requestId: message.payload.requestId,
              generatedAt: message.payload.generatedAt,
              entries: loadingEntries,
            }
          : {
              cwd,
              generatedAt: message.payload.generatedAt,
              entries: loadingEntries,
            };
      browser.send(
        JSON.stringify({
          ...envelope,
          message: {
            type: message.type,
            payload: nextPayload,
          },
        }),
      );
    });
  });

  return {
    async release(cwd: string) {
      await expect.poll(() => savedReadyByCwd.has(cwd), { timeout: 15_000 }).toBe(true);
      heldCwds.delete(cwd);
      const saved = savedReadyByCwd.get(cwd)!;
      saved.browser.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "providers_snapshot_update",
            payload: saved.payload,
          },
        }),
      );
    },
    waitForCreateAgentRequest(): Promise<AgentIntent> {
      const queued = capturedRequests.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<AgentIntent>((resolve) => {
        requestWaiter = resolve;
      });
    },
  };
}

test.describe("Agent profiles repair modeless provider preferences", () => {
  test.describe.configure({ timeout: 240_000 });

  test("applying a profile heals a stale mode before returning to Pi", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "profile-modeless-preferences-" });
    const profiles = await seedAgentProfiles([
      {
        id: "agent_profile_modeless_repair",
        name: "Approval work",
        provider: "mock",
        model: "one-minute-stream",
        modeId: "approval-test",
      },
    ]);
    const provider = await seedModelProvider({
      id: MODELESS_PROVIDER,
      label: "Pi profile test",
      extends: "pi",
      command: [process.execPath, path.resolve("e2e/fixtures/fake-pi-rpc.mjs")],
      models: [
        {
          id: MODELESS_MODEL,
          label: "Pi profile model",
          description: "Modeless profile regression model",
        },
      ],
    });
    await seedPoisonedModelessPreference(page);
    const createAgentRecorder = await captureWorkspaceAgentRequest(page, { block: true });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await selectNewWorkspaceProject(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });

      await openModelPicker(page);
      await applyProfileFromPicker(page, "Approval work");

      await expect
        .poll(() => readProviderModePreference(page, MODELESS_PROVIDER), { timeout: 10_000 })
        .toBeNull();
      await expect
        .poll(() => readProviderModePreference(page, "mock"), { timeout: 10_000 })
        .toBe("approval-test");

      await openModelPicker(page);
      await drillIntoProvider(page, MODELESS_PROVIDER);
      await page.getByRole("button", { name: /Pi profile model/ }).click();

      await submitNewWorkspacePrompt(page, "Create a Pi agent after repairing preferences.");
      const createAgentRequest = await createAgentRecorder.waitForRequest();
      expect(createAgentRequest).toMatchObject({
        config: { provider: MODELESS_PROVIDER },
      });
      expect(createAgentRequest.config).not.toHaveProperty("modeId");
    } finally {
      await workspace.cleanup();
      await provider.restore();
      await profiles.restore();
    }
  });

  test("cross-provider profile features survive immediate workspace creation", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "profile-feature-transition-" });
    const featureProviderId = "profile-feature-e2e";
    const featureModelId = "claude-opus-5";
    const profiles = await seedAgentProfiles([
      {
        id: "agent_profile_feature_transition",
        name: "Fast profile",
        provider: featureProviderId,
        model: featureModelId,
        modeId: "bypassPermissions",
        options: { fast_mode: true },
      },
    ]);
    const provider = await seedModelProvider({
      id: featureProviderId,
      label: "Profile feature test",
      models: [
        {
          id: featureModelId,
          label: "Profile feature model",
          description: "Cross-provider feature regression model",
        },
      ],
    });
    const createAgentRecorder = await captureWorkspaceAgentRequest(page, { block: true });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await selectNewWorkspaceProject(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });

      await openModelPicker(page);
      await applyProfileFromPicker(page, "Fast profile");
      await expect
        .poll(() => readProviderFeaturePreferences(page, featureProviderId), { timeout: 10_000 })
        .toEqual({ fast_mode: true });
      await submitNewWorkspacePrompt(page, "Create an agent with profile features.");

      const createAgentRequest = await createAgentRecorder.waitForRequest();
      expect(createAgentRequest).toMatchObject({
        config: {
          provider: featureProviderId,
          providerOptions: { fast_mode: true },
        },
      });
    } finally {
      await workspace.cleanup();
      await provider.restore();
      await profiles.restore();
    }
  });

  test("picking a profile while its provider is loading applies the full profile once ready, including when the same model was already remembered", async ({
    page,
  }) => {
    const delayedProviderId = "profile-loading-e2e";
    const delayedModelId = "claude-opus-5";
    const delayedModelLabel = "Delayed profile model";
    const profileName = "Delayed director";
    const profileSystemPrompt = "Act as director.";

    const firstWorkspace = await seedWorkspace({ repoPrefix: "profile-loading-cross-" });
    const secondWorkspace = await seedWorkspace({ repoPrefix: "profile-loading-same-model-" });
    const profiles = await seedAgentProfiles([
      {
        id: "agent_profile_loading_director",
        name: profileName,
        provider: delayedProviderId,
        model: delayedModelId,
        modeId: "bypassPermissions",
        options: { fast_mode: true },
        systemPrompt: profileSystemPrompt,
      },
    ]);
    const provider = await seedModelProvider({
      id: delayedProviderId,
      label: "Delayed profile provider",
      models: [
        {
          id: delayedModelId,
          label: delayedModelLabel,
          description: "Loading profile regression model",
        },
      ],
    });
    await page.addInitScript(
      ({ preferencesKey }) => {
        if (sessionStorage.getItem("__seeded_loading_profile_e2e")) return;
        sessionStorage.setItem("__seeded_loading_profile_e2e", "1");
        localStorage.setItem(
          preferencesKey,
          JSON.stringify({
            provider: "mock",
            providerPreferences: {
              mock: { model: "ten-second-stream", mode: "load-test" },
            },
          }),
        );
      },
      { preferencesKey: CREATE_AGENT_PREFERENCES_KEY },
    );
    const gate = await installDelayedProviderGate(page, {
      providerId: delayedProviderId,
      heldCwds: new Set([
        firstWorkspace.repoPath,
        firstWorkspace.workspaceDirectory,
        secondWorkspace.repoPath,
        secondWorkspace.workspaceDirectory,
      ]),
    });

    try {
      await test.step("cross-provider profile picked while loading applies once its provider becomes ready", async () => {
        await gotoAppShell(page);
        await waitForSidebarHydration(page);
        await openGlobalNewWorkspaceComposer(page);
        await selectNewWorkspaceProject(page, {
          projectKey: firstWorkspace.projectKey,
          projectDisplayName: firstWorkspace.projectDisplayName,
        });

        await expectComposerModel(page, "Ten second stream");
        await openModelPicker(page);
        await applyProfileFromPicker(page, profileName);
        await expectComposerModel(page, "Ten second stream");

        await gate.release(firstWorkspace.workspaceDirectory);
        await expectComposerModel(page, delayedModelLabel);
        await expectComposerMode(page, "Bypass");

        await submitNewWorkspacePrompt(page, "Start delayed profile chat.");
        const createAgentRequest = await gate.waitForCreateAgentRequest();
        expect(createAgentRequest).toMatchObject({
          config: {
            provider: delayedProviderId,
            model: delayedModelId,
            modeId: "bypassPermissions",
            systemPrompt: profileSystemPrompt,
            providerOptions: { fast_mode: true },
          },
        });
      });

      await test.step("same-model remembered draft still receives the profile prompt and options once ready", async () => {
        await gotoAppShell(page);
        await waitForSidebarHydration(page);
        await openGlobalNewWorkspaceComposer(page);
        await selectNewWorkspaceProject(page, {
          projectKey: secondWorkspace.projectKey,
          projectDisplayName: secondWorkspace.projectDisplayName,
        });

        await openModelPicker(page);
        await applyProfileFromPicker(page, profileName);

        await gate.release(secondWorkspace.workspaceDirectory);
        await expectComposerModel(page, delayedModelLabel);
        await expectComposerMode(page, "Bypass");

        await submitNewWorkspacePrompt(page, "Start remembered-model delayed profile chat.");
        const createAgentRequest = await gate.waitForCreateAgentRequest();
        expect(createAgentRequest).toMatchObject({
          config: {
            provider: delayedProviderId,
            model: delayedModelId,
            modeId: "bypassPermissions",
            systemPrompt: profileSystemPrompt,
            providerOptions: { fast_mode: true },
          },
        });
      });
    } finally {
      await firstWorkspace.cleanup();
      await secondWorkspace.cleanup();
      await provider.restore();
      await profiles.restore();
    }
  });
});
