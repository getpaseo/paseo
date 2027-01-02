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

  it("uses installed CLI binaries for native ACP harnesses instead of pinned npx packages", () => {
    expect(findProvider("auggie")).toMatchObject({
      version: "manual",
      command: ["auggie", "--acp"],
      env: undefined,
    });
    expect(findProvider("cline").command).toEqual(["cline", "--acp"]);
    expect(findProvider("dimcode").command).toEqual(["dimcode", "acp"]);
    expect(findProvider("dirac").command).toEqual(["dirac", "--acp"]);
    expect(findProvider("factory-droid")).toMatchObject({
      version: "manual",
      command: ["droid", "exec", "--output-format", "acp-daemon"],
      env: undefined,
    });
    expect(findProvider("gemini").command).toEqual(["gemini", "--acp"]);
    expect(findProvider("minimax-code")).toMatchObject({
      title: "MiniMax Code",
      version: "manual",
      command: ["mcode", "acp"],
    });
    expect(findProvider("minimax-code").iconSvg).toContain("<svg");
    expect(findProvider("nova").command).toEqual(["nova", "acp"]);
    expect(findProvider("qoder").command).toEqual(["qodercli", "--acp"]);
    expect(findProvider("qwen-code").command).toEqual(["qwen", "--acp", "--experimental-skills"]);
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
    const patch = buildAcpProviderConfigPatch(findProvider("vtcode"));

    expect(patch.providers?.vtcode?.env).toEqual({
      VT_ACP_ENABLED: "1",
      VT_ACP_ZED_ENABLED: "1",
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
