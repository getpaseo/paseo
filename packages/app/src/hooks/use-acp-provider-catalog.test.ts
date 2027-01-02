import { describe, expect, it } from "vitest";
import { ACP_PROVIDER_CATALOG } from "@/data/acp-provider-catalog";
import { buildAcpProviderConfigPatch, getAcpProviderCatalog } from "./use-acp-provider-catalog";

function findProvider(id: string) {
  const entry = getAcpProviderCatalog().find((provider) => provider.id === id);
  if (!entry) {
    throw new Error(`Missing ACP provider catalog entry: ${id}`);
  }
  return entry;
}

describe("ACP provider catalog", () => {
  it.each(["devin", "hermes", "kiro"])(
    "#7087: %s supplies its provider mark to the catalog picker",
    (provider) => {
      expect(findProvider(provider).iconSvg).toContain("<svg");
    },
  );

  it("vendors provider entries with unique ids and concrete commands", () => {
    const ids = new Set<string>();

    for (const entry of ACP_PROVIDER_CATALOG) {
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.title).not.toBe("");
      expect(entry.description).not.toBe("");
      expect(entry.installLink).toMatch(/^https:\/\//);
      expect(entry.command.length).toBeGreaterThan(0);
      expect(entry.command[0]).not.toBe("");
    }
  });

  it("bundles SVG icons for catalog entries that declare an icon", () => {
    const entriesWithIcons = ACP_PROVIDER_CATALOG.filter((entry) => entry.iconSvg !== null);

    expect(entriesWithIcons.length).toBeGreaterThan(0);
    for (const entry of entriesWithIcons) {
      expect(entry.iconSvg).toContain("<svg");
    }
  });

  it("does not offer Pi's unsupported ACP adapter", () => {
    expect(ACP_PROVIDER_CATALOG.some((entry) => entry.id === "pi-acp")).toBe(false);
  });

  it("#13414: does not offer Agoragentic, whose npm package the vendor withdrew", () => {
    expect(ACP_PROVIDER_CATALOG.some((entry) => entry.id === "agoragentic-acp")).toBe(false);
  });

  it("does not duplicate Mistral Vibe, which ships as a default-on bundled plugin provider", () => {
    expect(ACP_PROVIDER_CATALOG.some((entry) => entry.id === "mistral-vibe")).toBe(false);
  });

  it("does not duplicate Grok Build, which ships as a default-on bundled plugin provider", () => {
    expect(ACP_PROVIDER_CATALOG.some((entry) => entry.id === "grok")).toBe(false);
  });

  it("uses PATH commands for entries that were binary distributions upstream", () => {
    expect(findProvider("amp-acp").command).toEqual(["amp-acp"]);
    expect(findProvider("cursor").command).toEqual(["cursor-agent", "acp"]);
    expect(findProvider("codewhale").command).toEqual(["codewhale", "serve", "--acp"]);
    expect(findProvider("devin").command).toEqual(["devin", "acp"]);
    expect(findProvider("goose").command).toEqual(["goose", "acp"]);
    expect(findProvider("hoplite").command).toEqual(["hoplite", "acp"]);
    expect(findProvider("fx").command).toEqual(["fx", "acp"]);
    expect(findProvider("junie").command).toEqual(["junie", "--acp", "true"]);
    expect(findProvider("kiro").command).toEqual(["kiro-cli", "acp"]);
    expect(findProvider("poolside").command).toEqual(["pool", "acp"]);
    expect(findProvider("traecli").command).toEqual(["traecli", "acp", "serve"]);
  });

  it("offers MiniMax Code through its pinned public ACP package", () => {
    expect(findProvider("minimax-code")).toMatchObject({
      title: "MiniMax Code",
      version: "0.6.13",
      // The package publishes `mcode`, not `code`, so npx needs the package and
      // the binary named separately.
      command: ["npx", "-y", "-p", "@minimax-ai/code@0.6.13", "mcode", "acp"],
    });
    expect(findProvider("minimax-code").iconSvg).toContain("<svg");
  });

  it("offers GLM Agent on a version whose ACP SDK resolves on Node 22", () => {
    // 1.15.0 pulls @agentclientprotocol/sdk 2.x, which imports `zod/v4` as a
    // directory. Node's ESM resolver rejects that, so the agent never answers
    // `initialize` and the provider times out.
    expect(findProvider("glm-acp-agent")).toMatchObject({
      title: "GLM Agent",
      version: "1.16.0",
      command: ["npx", "-y", "glm-acp-agent@1.16.0"],
    });
    expect(findProvider("glm-acp-agent").iconSvg).toContain("<svg");
  });

  it("offers Hoplite through its local ACP bridge with the Hoplite mark", () => {
    expect(findProvider("hoplite")).toMatchObject({
      title: "Hoplite",
      command: ["hoplite", "acp"],
      installLink: "https://hoplite.sh/docs/cli#install",
    });
    expect(buildAcpProviderConfigPatch(findProvider("hoplite"), () => true)).toEqual({
      providers: {
        hoplite: { enabled: true },
      },
    });
    const ids = getAcpProviderCatalog().map((entry) => entry.id);
    expect(ids.indexOf("hermes")).toBeLessThan(ids.indexOf("hoplite"));
    expect(ids.indexOf("hoplite")).toBeLessThan(ids.indexOf("junie"));
    expect(findProvider("hoplite").iconSvg).toContain('fill="currentColor"');
  });

  it("offers fx as a bundled provider gated on its own host feature", () => {
    expect(findProvider("fx")).toMatchObject({
      title: "fx",
      installLink: "https://fx.sh/docs/getting-started/installation",
    });
    expect(findProvider("fx").iconSvg).toContain('fill="currentColor"');
    const supported: string[] = [];
    expect(
      buildAcpProviderConfigPatch(findProvider("fx"), (feature) => {
        supported.push(feature);
        return true;
      }),
    ).toEqual({ providers: { fx: { enabled: true } } });
    expect(supported).toEqual(["fxProvider"]);
  });

  it.each([
    ["hoplite", "Hoplite"],
    ["fx", "fx"],
  ])("rejects unsupported bundled %s before producing a patch", (id, title) => {
    const unsupported = () => false;
    expect(() => buildAcpProviderConfigPatch(findProvider(id), unsupported)).toThrow(
      `Update the host to add ${title}.`,
    );
  });

  it("maps a catalog entry to the daemon provider config patch", () => {
    expect(buildAcpProviderConfigPatch(findProvider("amp-acp"))).toEqual({
      providers: {
        "amp-acp": {
          extends: "acp",
          label: "Amp",
          description: "ACP wrapper for Amp - the frontier coding agent",
          command: ["amp-acp"],
          env: {},
        },
      },
    });
  });

  it("preserves provider env in the daemon config patch", () => {
    const patch = buildAcpProviderConfigPatch(findProvider("auggie"));

    expect(patch.providers?.auggie?.env).toEqual({
      AUGMENT_DISABLE_AUTO_UPDATE: "1",
    });
  });

  it("registers Gajae Code with its ACP command and permission-prompt env", () => {
    const patch = buildAcpProviderConfigPatch(findProvider("gjc"));

    expect(patch.providers?.gjc?.command).toEqual(["gjc", "acp"]);
    expect(patch.providers?.gjc?.env).toEqual({ GJC_ACP_PERMISSION_MODE: "prompt" });
  });

  it("preserves provider params in the daemon config patch", () => {
    const droidPatch = buildAcpProviderConfigPatch(findProvider("factory-droid"));

    expect(droidPatch.providers?.["factory-droid"]?.params).toEqual({
      supportsMcpServers: false,
    });
  });
});

it.each([
  { id: "goose", feature: "gooseProvider" },
  { id: "hermes", feature: "hermesProvider" },
] as const)(
  "adds bundled $id on capable hosts and uses the ACP config on older hosts",
  ({ id, feature }) => {
    const entry = findProvider(id);
    expect(buildAcpProviderConfigPatch(entry, (supported) => supported === feature)).toEqual({
      providers: { [id]: { enabled: true } },
    });
    expect(buildAcpProviderConfigPatch(entry)).toEqual({
      providers: {
        [id]: {
          extends: "acp",
          label: entry.title,
          description: entry.description,
          command: [id, "acp"],
          env: {},
        },
      },
    });
  },
);
