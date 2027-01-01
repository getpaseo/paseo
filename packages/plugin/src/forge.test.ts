import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineForgeClientProvider,
  defineForgeFacts,
  defineForgeServerProvider,
  ForgeAuthenticationError,
  ForgeCliMissingError,
  ForgeCommandError,
  formatCheckDuration,
  GITHUB_LINE_ANCHOR,
  GITLAB_LINE_ANCHOR,
  renderForgeLineAnchor,
  type PluginForgeMergeCapability,
  type PluginForgeServerService,
  type PullRequestCheck,
} from "./forge.js";

const ACME_DEF = {
  id: "acme",
  displayName: "Acme",
  changeRequestAbbrev: "MR",
  changeRequestNoun: "merge request",
  changeRequestNumberPrefix: "!",
  issueNumberPrefix: "#",
  signIn: null,
  cloudHosts: ["code.acme.test"],
} as const;

const mergeCap = (
  directMergeReady: boolean,
  method: "squash" | "merge",
): PluginForgeMergeCapability => ({
  directMergeReady,
  canEnableAutoMerge: false,
  autoMergeEnabled: false,
  canDisableAutoMerge: false,
  mergeBlockedByQueue: false,
  allowedMethods: [method],
  preferredMethod: method,
});

describe("Forge plugin definitions", () => {
  it("exposes open traits, typed client facts, declarative views, and avoids double parsing", () => {
    const check: PullRequestCheck = {
      name: "Deploy approval",
      status: "skipped",
      url: null,
      traits: ["manual", "future-forge-trait"],
    };
    expect(check.traits).toEqual(["manual", "future-forge-trait"]);

    let transformCalls = 0;
    const schema = z.object({ forge: z.literal("acme"), ready: z.boolean() }).transform((value) => {
      transformCalls += 1;
      return value;
    });
    const provider = defineForgeClientProvider({
      definition: ACME_DEF,
      facts: defineForgeFacts({
        family: "acme",
        schema,
        deriveMergeCapability: ({ ready }) => mergeCap(ready, "squash"),
      }),
      view: {
        icon: { kind: "svg-path", viewBox: [0, 0, 24, 24], path: "M0 0h24v24H0z" },
        brandColor: { light: "#123456", dark: "#abcdef" },
      },
    });
    const parsed = provider.facts!.schema.parse({ forge: "acme", ready: true });
    expect(provider.definition.id).toBe("acme");
    expect(provider.facts?.deriveMergeCapability?.(parsed)).toEqual(mergeCap(true, "squash"));
    expect(transformCalls).toBe(1);
    expect(provider.view?.icon.kind).toBe("svg-path");
  });

  it("preserves server providers and classifies forge failures without leaking metadata", () => {
    const service = {} as PluginForgeServerService;
    expect(defineForgeServerProvider({ definition: ACME_DEF, service }).service).toBe(service);
    expect(new ForgeCliMissingError("missing").kind).toBe("missing-cli");
    expect(new ForgeAuthenticationError("sign in", { stderr: "expired" }).kind).toBe(
      "auth-failure",
    );
    const err = new ForgeCommandError(
      { brand: "Acme", binary: "acme" },
      { args: ["merge", "--body", "secret"], cwd: "/repo", exitCode: 1, stderr: "stderr" },
    );
    expect(err).toMatchObject({
      kind: "command-error",
      message: "Acme CLI command failed: acme",
      args: ["merge", "--body", "secret"],
      cwd: "/repo",
      stderr: "stderr",
    });
    expect(Object.keys(err)).not.toEqual(
      expect.arrayContaining(["brand", "binary", "args", "cwd", "stderr"]),
    );
  });
});

describe("formatCheckDuration", () => {
  it("formats valid spans and returns undefined for invalid or non-advancing spans", () => {
    expect(formatCheckDuration("2026-01-01T00:00:00Z", "2026-01-01T00:00:42Z")).toBe("42s");
    expect(formatCheckDuration("2026-01-01T00:00:00Z", "2026-01-01T00:03:07Z")).toBe("3m 7s");
    expect(formatCheckDuration(null, "2026-01-01T00:00:42Z")).toBeUndefined();
    expect(formatCheckDuration("2026-01-01T00:00:00Z", null)).toBeUndefined();
    expect(formatCheckDuration("not a date", "2026-01-01T00:00:42Z")).toBeUndefined();
    expect(formatCheckDuration("2026-01-01T00:00:42Z", "2026-01-01T00:00:42Z")).toBeUndefined();
  });
});

describe("renderForgeLineAnchor", () => {
  it("renders built-in, custom, single-only, and collapsed line anchors", () => {
    expect(renderForgeLineAnchor(GITHUB_LINE_ANCHOR, 12)).toBe("#L12");
    expect(renderForgeLineAnchor(GITHUB_LINE_ANCHOR, 12, 20)).toBe("#L12-L20");
    expect(renderForgeLineAnchor(GITLAB_LINE_ANCHOR, 12, 20)).toBe("#L12-20");
    const custom = { single: "#line-{start}", range: "#lines-{start}..{end}" };
    expect(renderForgeLineAnchor(custom, 3)).toBe("#line-3");
    expect(renderForgeLineAnchor(custom, 3, 9)).toBe("#lines-3..9");
    expect(renderForgeLineAnchor({ single: "#L{start}" }, 4, 10)).toBe("#L4");
    expect(renderForgeLineAnchor(GITHUB_LINE_ANCHOR, 7, 7)).toBe("#L7");
    expect(renderForgeLineAnchor(GITHUB_LINE_ANCHOR, 7, 3)).toBe("#L7");
  });
});
