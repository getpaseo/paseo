import { describe, expect, it } from "vitest";
import type { PluginForgeClientProviderContribution } from "@getpaseo/plugin";
import { ClientForgeRegistry } from "./client-forge-registry";
import { buildForgeSetupGuidance, computeForgeSetupAction } from "./forge-setup";

const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}:${JSON.stringify(values ?? {})}`) as never;

function hostWith(
  overrides: Partial<PluginForgeClientProviderContribution> & {
    signIn?: PluginForgeClientProviderContribution["definition"]["signIn"];
    pluginId?: string;
  } = {},
) {
  const { signIn = null, pluginId = "acme-plugin", ...rest } = overrides;
  const registry = new ClientForgeRegistry();
  registry.replaceHost("host", [
    {
      pluginId,
      contribution: {
        definition: {
          id: "acme",
          displayName: "Acme",
          changeRequestAbbrev: "PR",
          changeRequestNoun: "pull request",
          changeRequestNumberPrefix: "#",
          issueNumberPrefix: "#",
          signIn,
          cloudHosts: ["forge.example.com"],
        },
        ...rest,
      },
    },
  ]);
  return registry.getHostSnapshot("host");
}

describe("forge setup guidance", () => {
  it("routes token forges to owning plugin settings, falls back neutrally, and keeps CLI wording", () => {
    const token = buildForgeSetupGuidance({
      action: "sign_in",
      forge: "acme",
      host: "forge.example.com",
      clientForgeHost: hostWith({ pluginId: "owning-plugin", setup: { screenId: "credentials" } }),
      t,
    });
    expect(token?.message).toContain("workspace.git.forgeSetup.openSettings");
    expect(token?.setup).toEqual({ pluginId: "owning-plugin", screenId: "credentials" });

    const neutral = buildForgeSetupGuidance({
      action: "sign_in",
      forge: "acme",
      host: null,
      clientForgeHost: hostWith(),
      t,
    });
    expect(neutral?.message).toContain("workspace.git.forgeSetup.generic");
    expect(neutral?.setup).toBeNull();

    const cliHost = hostWith({
      signIn: { cli: "acme", command: "acme auth login" },
      setup: { screenId: "credentials" },
    });
    expect(
      buildForgeSetupGuidance({
        action: "install_cli",
        forge: "acme",
        host: null,
        clientForgeHost: cliHost,
        t,
      }),
    ).toEqual({
      message: expect.stringContaining("workspace.git.forgeSetup.installCli"),
      setup: null,
    });
    expect(
      buildForgeSetupGuidance({
        action: "sign_in",
        forge: "acme",
        host: null,
        clientForgeHost: cliHost,
        t,
      }),
    ).toEqual({ message: expect.stringContaining("workspace.git.forgeSetup.signIn"), setup: null });
    expect(
      buildForgeSetupGuidance({
        action: null,
        forge: "acme",
        host: null,
        clientForgeHost: hostWith({ setup: { screenId: "credentials" } }),
        t,
      }),
    ).toBeNull();
  });

  it("maps auth states and suppresses unsupported plugin forges", () => {
    const base = { forge: "acme" as const, forgeProvidersSupported: true };
    expect(computeForgeSetupAction({ ...base, authState: "cli_missing" })).toBe("install_cli");
    expect(computeForgeSetupAction({ ...base, authState: "unauthenticated" })).toBe("sign_in");
    expect(computeForgeSetupAction({ ...base, authState: "authenticated" })).toBeNull();
    expect(computeForgeSetupAction({ ...base, authState: undefined })).toBeNull();
    expect(
      computeForgeSetupAction({
        forge: "acme",
        forgeProvidersSupported: false,
        authState: "unauthenticated",
      }),
    ).toBeNull();
  });
});
