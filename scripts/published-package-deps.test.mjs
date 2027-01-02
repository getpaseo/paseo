import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";
import {
  auditPublishedPackages,
  collectPackageShippedFiles,
  extractRuntimeSpecifiers,
  getWorkspaceManifests,
  matchesPackageExport,
  repoRoot,
} from "./published-package-deps.mjs";

test("the published server pins the Linux x64 Sherpa addon to its wrapper version", () => {
  const server = getWorkspaceManifests(repoRoot).get("@getpaseo/server");
  assert.ok(server);
  const wrapperVersion = server.manifest.dependencies["sherpa-onnx-node"];
  assert.match(wrapperVersion, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
  assert.equal(server.manifest.optionalDependencies?.["sherpa-onnx-linux-x64"], wrapperVersion);
});

test("all published @getpaseo/* packages declare every runtime dependency and valid exports", () => {
  const workspaces = getWorkspaceManifests(repoRoot);
  const packages = PUBLISH_WORKSPACES.map((pkgName) => {
    const info = workspaces.get(pkgName);
    assert.ok(info, `Published workspace ${pkgName} was not found in root package.json workspaces`);
    return {
      name: pkgName,
      dir: info.dir,
      relDir: info.relDir,
      manifest: info.manifest,
      files: collectPackageShippedFiles(pkgName, info, repoRoot),
    };
  });

  for (const pkg of packages) {
    assert.ok(pkg.files.length > 0, `Expected shipped files for ${pkg.name}`);
  }

  const violations = auditPublishedPackages({ packages, rootDir: repoRoot });
  assert.equal(
    violations.length,
    0,
    `Published package dependency guardrail failed (${violations.length} issue(s)):\n- ${violations.join("\n- ")}`,
  );
});

test("guardrail catches missing runtime dependencies such as pre-#15563 @noble/curves", () => {
  const workspaces = getWorkspaceManifests(repoRoot);
  const serverInfo = workspaces.get("@getpaseo/server");
  assert.ok(serverInfo);

  // Clone @getpaseo/server's manifest without @noble/curves (the pre-#15563 state).
  const manifestWithoutNoble = structuredClone(serverInfo.manifest);
  delete manifestWithoutNoble.dependencies["@noble/curves"];

  const cryptoFile = path.join(serverInfo.dir, "src/server/access/internal/crypto.ts");
  assert.ok(existsSync(cryptoFile), "Expected access/internal/crypto.ts to exist");
  const shippedServerFiles = collectPackageShippedFiles("@getpaseo/server", serverInfo, repoRoot);
  assert.ok(
    shippedServerFiles.includes(path.resolve(cryptoFile)),
    "Expected access/internal/crypto.ts to be included in audited @getpaseo/server files",
  );

  const violations = auditPublishedPackages({
    packages: [
      {
        name: "@getpaseo/server",
        dir: serverInfo.dir,
        relDir: serverInfo.relDir,
        manifest: manifestWithoutNoble,
        files: [cryptoFile],
      },
    ],
    rootDir: repoRoot,
    exceptions: [],
  });

  assert.ok(
    violations.some(
      (message) =>
        message.includes("access/internal/crypto.ts") &&
        message.includes('"@noble/curves" is not declared'),
    ),
    `Expected missing @noble/curves violation, got:\n${violations.join("\n")}`,
  );
});

test("extractor catches runtime imports/requires/resolves including fallback createRequire anchors", () => {
  const sample = `
    import type { TypeOnly } from "type-only-pkg";
    import { type AlsoTypeOnly } from "also-type-only-pkg";
    import { realVal, type MixedType } from "runtime-static-pkg";
    import "side-effect-pkg";
    export type { ReexportedType } from "export-type-pkg";
    export { type NamedTypeOnly } from "named-export-type-pkg";
    export { realExport } from "runtime-reexport-pkg";
    import { createRequire } from "node:module";
    import fs from "node:fs";

    const CONST_SPEC = "const-resolved-pkg/sub";
    const localReq = createRequire(import.meta.url);
    const depReq = createRequire(localReq.resolve("declared-dep/package.json"));

    export async function run(platform: string, options?: { resolveFrom?: string }) {
      await import("dynamic-import-pkg");
      localReq("local-require-pkg");
      localReq.resolve(CONST_SPEC);
      // Fallback anchor that defaults to import.meta.url must still be audited as package-local:
      const fallbackReq = createRequire(options?.resolveFrom ?? import.meta.url);
      const manifest = fallbackReq.resolve("sherpa-onnx-node/package.json");
      const anchoredViaVar = createRequire(manifest);
      anchoredViaVar.resolve(\`sherpa-onnx-\${platform}/package.json\`);
      // Anchored on declared-dep, so dynamic platform package is allowed:
      depReq.resolve(\`declared-dep-\${platform}/package.json\`);
      // Unanchored dynamic package resolves from package-local resolvers must be flagged:
      localReq.resolve(\`unanchored-\${platform}/package.json\`);
      fallbackReq.resolve(\`unanchored-fallback-\${platform}/package.json\`);
      return [realVal, fs];
    }
  `;

  const { specifiers, dynamicResolveIssues } = extractRuntimeSpecifiers(
    "/virtual/sample.ts",
    sample,
  );
  const names = specifiers.map((entry) => entry.specifier);

  assert.deepEqual(names, [
    "runtime-static-pkg",
    "side-effect-pkg",
    "runtime-reexport-pkg",
    "node:module",
    "node:fs",
    "declared-dep/package.json",
    "dynamic-import-pkg",
    "local-require-pkg",
    "const-resolved-pkg/sub",
    "sherpa-onnx-node/package.json",
  ]);
  assert.equal(dynamicResolveIssues.length, 2);
  assert.match(dynamicResolveIssues[0].text, /unanchored-/);
  assert.match(dynamicResolveIssues[1].text, /unanchored-fallback-/);
});

test("matchesPackageExport validates exact and wildcard exports", () => {
  const pkg = {
    exports: {
      ".": { default: "./dist/index.js" },
      "./server": { default: "./dist/server/index.js" },
      "./internal/*": { default: "./dist/internal/*.js" },
      "./internal/private": null,
    },
  };

  assert.equal(matchesPackageExport(pkg, "."), true);
  assert.equal(matchesPackageExport(pkg, "./server"), true);
  assert.equal(matchesPackageExport(pkg, "./internal/foo"), true);
  assert.equal(matchesPackageExport(pkg, "./internal/private"), false);
  assert.equal(matchesPackageExport(pkg, "./missing"), false);
});
