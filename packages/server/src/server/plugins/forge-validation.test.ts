import { describe, expect, it } from "vitest";
import type { PullRequestCheckoutTarget } from "@getpaseo/plugin/server";
import { parsePluginForgeResult } from "./forge-validation.js";

describe("plugin Forge checkout targets", () => {
  it.each(["branch", "pull-ref"] as const)(
    "preserves the %s head kind and explicit headTrust",
    (headRefKind) => {
      const target: PullRequestCheckoutTarget = {
        number: 7,
        baseRefName: "main",
        headRefName: "refs/pull/7/head",
        headRefKind,
        headOwnerLogin: null,
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: false,
        headTrust:
          headRefKind === "pull-ref"
            ? { trusted: false, headRepository: "unknown repository" }
            : { trusted: true },
      };

      expect(parsePluginForgeResult("getPullRequestCheckoutTarget", target)).toEqual(target);
    },
  );

  it("derives fail-closed headTrust when a plugin omits it", () => {
    const pullRefTarget: PullRequestCheckoutTarget = {
      number: 7,
      baseRefName: "main",
      headRefName: "refs/pull/7/head",
      headRefKind: "pull-ref",
      headOwnerLogin: "alice",
      headRepositorySshUrl: null,
      headRepositoryUrl: "https://forge.example.com/alice/repo",
      isCrossRepository: false,
    };
    expect(parsePluginForgeResult("getPullRequestCheckoutTarget", pullRefTarget)).toEqual({
      ...pullRefTarget,
      headTrust: { trusted: false, headRepository: "alice/repo" },
    });

    const sameRepoBranchTarget: PullRequestCheckoutTarget = {
      ...pullRefTarget,
      headRefName: "feat/demo",
      headRefKind: "branch",
    };
    expect(parsePluginForgeResult("getPullRequestCheckoutTarget", sameRepoBranchTarget)).toEqual({
      ...sameRepoBranchTarget,
      headTrust: { trusted: true },
    });
  });
});
