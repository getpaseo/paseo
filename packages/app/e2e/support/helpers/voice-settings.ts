import { rename, mkdir, rmdir } from "node:fs/promises";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";
import { daemonWsRoutePattern } from "./daemon-port";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { getServerId } from "./server-id";
import { expectSettingsHeader, openHostSection, openSettingsHost } from "./settings";

export type SpeechSiteLabel = "Speech-to-text" | "Listening" | "Speaking";
type SpeechSiteId = "dictation.stt" | "voiceMode.stt" | "voiceMode.tts";

export async function openVoiceSettings(page: Page): Promise<void> {
  const serverId = getServerId();
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHost(page, serverId);
  await openHostSection(page, serverId, "voice");
  await expectSettingsHeader(page, "Voice");
}

function speechSiteRow(page: Page, label: SpeechSiteLabel): Locator {
  return page.getByRole("button", { name: new RegExp(`^${label}, `) });
}

export async function expectSpeechSiteSummary(
  page: Page,
  label: SpeechSiteLabel,
  summary: string,
): Promise<void> {
  await expect(speechSiteRow(page, label)).toHaveAccessibleName(`${label}, ${summary}`);
}

/** Opens the provider sheet for one use site and returns it. */
export async function openSpeechSite(page: Page, label: SpeechSiteLabel): Promise<Locator> {
  await speechSiteRow(page, label).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(label, { exact: true })).toBeVisible();
  return sheet;
}

export function providerOption(
  sheet: Locator,
  provider: "Local" | "OpenAI" | "OpenAI-compatible",
): Locator {
  return sheet.getByRole("button", { name: provider, exact: true });
}

export function apiKeyInput(sheet: Locator): Locator {
  return sheet.getByRole("textbox", { name: "API key" });
}

export function baseUrlInput(sheet: Locator): Locator {
  return sheet.getByRole("textbox", { name: "Base URL" });
}

export function clearApiKeyButton(sheet: Locator): Locator {
  return sheet.getByRole("button", { name: "Clear", exact: true });
}

export function keepApiKeyButton(sheet: Locator): Locator {
  return sheet.getByRole("button", { name: "Keep", exact: true });
}

export async function selectComboboxValue(
  page: Page,
  sheet: Locator,
  fieldLabel: "Model" | "Voice",
  value: string,
): Promise<void> {
  await sheet.getByRole("button", { name: new RegExp(`^${fieldLabel}: `) }).click();
  const placeholder =
    fieldLabel === "Model" ? "Search or enter model ID..." : "Search or enter voice ID...";
  const searchInput = page.getByPlaceholder(placeholder);
  await expect(searchInput).toBeVisible();
  await searchInput.fill(value);
  const customOption = page.getByRole("option", { name: `Use "${value}"`, exact: true });
  await expect(customOption).toBeVisible();
  await customOption.click();
  await expect(sheet.getByRole("button", { name: `${fieldLabel}: ${value}` })).toBeVisible();
}

export async function routeUnknownDictationProvider(
  page: Page,
  providerId: string,
): Promise<{
  savedPatches: Array<Record<string, unknown>>;
}> {
  const savedPatches: Array<Record<string, unknown>> = [];
  let lastConfig: Record<string, unknown> | null = null;
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw) as {
            type?: string;
            message?: { type?: string; requestId?: string; config?: Record<string, unknown> };
          };
          if (
            parsed.type === "session" &&
            parsed.message?.type === "set_daemon_config_request" &&
            parsed.message.config
          ) {
            savedPatches.push(parsed.message.config);
            const nextConfig = structuredClone(lastConfig ?? {});
            const features = nextConfig.features as
              | { dictation?: { stt?: Record<string, unknown> } }
              | undefined;
            if (features?.dictation) {
              features.dictation.stt = { provider: "local" };
            }
            lastConfig = nextConfig;
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "set_daemon_config_response",
                  payload: { requestId: parsed.message.requestId, config: nextConfig },
                },
              }),
            );
            return;
          }
        } catch {
          // Forward non-JSON frames unchanged.
        }
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw) as {
            type?: string;
            message?: {
              type?: string;
              payload?: {
                config?: {
                  features?: { dictation?: { stt?: Record<string, unknown> } };
                  envOverrides?: Record<string, string>;
                };
              };
            };
          };
          if (
            parsed.type === "session" &&
            parsed.message?.type === "get_daemon_config_response" &&
            parsed.message.payload?.config
          ) {
            const config = parsed.message.payload.config;
            if (config.features?.dictation) {
              config.features.dictation.stt = { provider: providerId };
            }
            if (config.envOverrides) {
              delete config.envOverrides["features.dictation.stt.provider"];
            }
            lastConfig = structuredClone(config) as Record<string, unknown>;
            ws.send(JSON.stringify(parsed));
            return;
          }
        } catch {
          // Forward non-JSON frames unchanged.
        }
      }
      ws.send(raw);
    });
  });
  return { savedPatches };
}

export async function saveSpeechSite(sheet: Locator): Promise<void> {
  await sheet.getByRole("button", { name: "Save", exact: true }).click();
}

export async function expectSheetClosed(page: Page): Promise<void> {
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/** The speech site as the daemon reports it; the API key itself never leaves the daemon. */
export async function readSpeechSite(siteId: SpeechSiteId): Promise<Record<string, unknown>> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  try {
    const { config } = await client.getDaemonConfig();
    const features = config.features as Record<string, Record<string, unknown>>;
    const [feature, site] = siteId.split(".");
    return features[feature][site] as Record<string, unknown>;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function seedSpeechSite(
  siteId: SpeechSiteId,
  patch: Record<string, unknown>,
): Promise<void> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  try {
    const [feature, site] = siteId.split(".");
    await client.patchDaemonConfig({ features: { [feature]: { [site]: patch } } });
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** Puts a speech site back to the default provider so later tests start from a known state. */
export async function resetSpeechSite(siteId: SpeechSiteId): Promise<void> {
  await seedSpeechSite(siteId, { provider: "local" });
}

/** Makes the daemon's config file unreadable for the duration of `run`. */
export async function withUnwritableDaemonConfig(run: () => Promise<void>): Promise<void> {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome) throw new Error("E2E_PASEO_HOME is required to break the daemon config");
  const configPath = path.join(paseoHome, "config.json");
  const asidePath = `${configPath}.aside`;
  await rename(configPath, asidePath);
  await mkdir(configPath);
  try {
    await run();
  } finally {
    await rmdir(configPath);
    await rename(asidePath, configPath);
  }
}
