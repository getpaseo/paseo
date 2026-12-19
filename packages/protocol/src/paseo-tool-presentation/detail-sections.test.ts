import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { orderedEntries } from "./detail-sections.js";
import { buildPaseoToolDetailSections } from "./index.js";

describe("Paseo tool-call detail presentation", () => {
  it.each(["mcp__paseo__create_agent", "paseo.create_agent", "paseo_remote.create_agent"])(
    "shares one create-agent mapping for %s",
    (toolName) => {
      expect(
        buildPaseoToolDetailSections(
          toolName,
          {
            workspaceId: "wks_123",
            provider: "codex/gpt-5.4",
            title: "Greeter",
            initialPrompt: "Say hello back.\nDo nothing else.",
            notifyOnFinish: true,
          },
          { agentId: "agt_123", status: "idle" },
        ),
      ).toEqual([
        {
          kind: "prose",
          title: "Prompt",
          text: "Say hello back.\nDo nothing else.",
        },
        {
          kind: "fields",
          title: "Details",
          fields: [
            { label: "Title", value: "Greeter" },
            { label: "Provider", value: "codex/gpt-5.4" },
            { label: "Workspace", value: "wks_123" },
            { label: "Notify on finish", value: "Yes" },
          ],
        },
        {
          kind: "fields",
          title: "Result",
          fields: [
            { label: "Agent", value: "agt_123" },
            { label: "Status", value: "idle" },
          ],
        },
      ]);
    },
  );

  it("formats schedule cadence and nested settings without JSON syntax", () => {
    const sections = buildPaseoToolDetailSections(
      "mcp__paseo__create_schedule",
      {
        prompt: "Say hello back.",
        cron: "0 9 * * 1",
        timezone: "Europe/Berlin",
        provider: "codex/gpt-5.4",
        archiveOnFinish: false,
        maxRuns: 1,
      },
      {
        id: "sch_123",
        status: "active",
        nextRunAt: "2026-09-07T09:00:00.000Z",
        target: { type: "new-agent", mode: "read-only" },
      },
    );

    expect(sections?.slice(0, 2)).toMatchObject([
      { kind: "prose", title: "Prompt", text: "Say hello back." },
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Cron", value: "0 9 * * 1" },
          { label: "Timezone", value: "Europe/Berlin" },
          { label: "Provider", value: "codex/gpt-5.4" },
          { label: "Archive on finish", value: "No" },
          { label: "Maximum runs", value: "1" },
        ],
      },
    ]);
    expect(JSON.stringify(sections)).not.toContain('\\"new-agent\\"');
    expect(sections?.at(-1)).toEqual({
      kind: "fields",
      title: "Result",
      fields: [
        { label: "ID", value: "sch_123" },
        { label: "Status", value: "active" },
        { label: "Next run", value: "2026-09-07T09:00:00.000Z" },
      ],
    });
  });

  it("unwraps MCP result envelopes instead of exposing JSON-encoded text", () => {
    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__send_agent_prompt",
        { prompt: "Say hello back." },
        {
          meta: null,
          content: [
            {
              type: "text",
              text: '{"success":true,"status":"idle","lastMessage":"Hello back."}',
            },
          ],
          structuredContent: {
            success: true,
            status: "idle",
            lastMessage: "Hello back.",
          },
        },
      )?.at(-1),
    ).toEqual({
      kind: "fields",
      title: "Result",
      fields: [
        { label: "Status", value: "idle" },
        { label: "Last message", value: "Hello back." },
      ],
    });
  });

  it("uses readable fallback fields for newly added Paseo tools", () => {
    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__future_tool",
        { opaqueThing: ["one", "two"], enabled: false },
        { success: true },
      ),
    ).toEqual([
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Enabled", value: "No" },
          { label: "Opaque thing", value: "• one\n• two" },
        ],
      },
      {
        kind: "fields",
        title: "Result",
        fields: [{ label: "Success", value: "Yes" }],
      },
    ]);
  });

  it("leaves non-Paseo tools alone", () => {
    expect(buildPaseoToolDetailSections("mcp__github__create_issue", {}, {})).toBeNull();
  });

  it("handles empty and single-key payloads and mixes known with unknown keys", () => {
    expect(buildPaseoToolDetailSections("mcp__paseo__create_agent", {}, {})).toEqual([]);
    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__create_agent",
        { workspaceId: "wks_1", zebra: "z", alpha: "a", title: "Worker", ignored: undefined },
        { agentId: "agt_1" },
      ),
    ).toEqual([
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Title", value: "Worker" },
          { label: "Workspace", value: "wks_1" },
          { label: "Alpha", value: "a" },
          { label: "Zebra", value: "z" },
        ],
      },
      {
        kind: "fields",
        title: "Result",
        fields: [{ label: "Agent", value: "agt_1" }],
      },
    ]);
  });
});

function baselineOrderedEntries(
  value: Record<string, unknown>,
  order: readonly string[] = [],
  omittedKey?: string,
  includedKeys?: readonly string[],
): Array<[string, unknown]> {
  const included = includedKeys ? new Set(includedKeys) : null;
  const keys = Object.keys(value).filter(
    (key) => key !== omittedKey && value[key] !== undefined && (!included || included.has(key)),
  );
  const rank = new Map(order.map((key, index) => [key, index]));
  keys.sort((left, right) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank || left.localeCompare(right);
  });
  return keys.map((key) => [key, value[key]]);
}

describe("orderedEntries", () => {
  it("honors ordering and inclusion arrays edited between calls", () => {
    const payload = { alpha: 1, beta: 2, gamma: 3 };
    const order = ["alpha", "beta"];
    const included = ["alpha", "beta"];

    expect(orderedEntries(payload, order, undefined, included)).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ]);

    order.reverse();
    included[1] = "gamma";
    expect(orderedEntries(payload, order, undefined, included)).toEqual([
      ["alpha", 1],
      ["gamma", 3],
    ]);
    expect(orderedEntries(payload, order)).toEqual([
      ["beta", 2],
      ["alpha", 1],
      ["gamma", 3],
    ]);
  });

  it("handles empty and single-key payloads without unnecessary sorting", () => {
    expect(orderedEntries({})).toEqual([]);
    expect(orderedEntries({ only: undefined })).toEqual([]);
    expect(orderedEntries({ only: 1 }, ["a", "b"])).toEqual([["only", 1]]);
    expect(orderedEntries({ only: 1, skip: 2 }, ["a"], "skip")).toEqual([["only", 1]]);
    expect(orderedEntries({ a: null, b: undefined }, ["b", "a"])).toEqual([["a", null]]);
  });

  it("orders known keys by rank and falls back to alphabetical order for unknown keys", () => {
    const order = ["title", "provider", "workspaceId"] as const;
    const payload = {
      zeta: 1,
      workspaceId: "wks_1",
      alpha: 2,
      title: "Agent",
      beta: 3,
      provider: "codex",
      omitted: "skip",
      missing: undefined,
    };
    const expected = baselineOrderedEntries(payload, order, "omitted");
    // Call twice to exercise WeakMap cache hit on repeated `order` reference.
    expect(orderedEntries(payload, order, "omitted")).toEqual(expected);
    expect(orderedEntries(payload, order, "omitted")).toEqual([
      ["title", "Agent"],
      ["provider", "codex"],
      ["workspaceId", "wks_1"],
      ["alpha", 2],
      ["beta", 3],
      ["zeta", 1],
    ]);
  });

  it("supports custom includedKeys with both matching and distinct order arrays", () => {
    const sameOrderAndIncluded = ["id", "status", "nextRunAt", "expiresAt"] as const;
    const payload = {
      extra: "ignore",
      nextRunAt: "2026-09-07",
      id: "sch_1",
      status: undefined,
      expiresAt: null,
    };
    expect(orderedEntries(payload, sameOrderAndIncluded, undefined, sameOrderAndIncluded)).toEqual([
      ["id", "sch_1"],
      ["nextRunAt", "2026-09-07"],
      ["expiresAt", null],
    ]);
    expect(orderedEntries(payload, sameOrderAndIncluded, "id", sameOrderAndIncluded)).toEqual([
      ["nextRunAt", "2026-09-07"],
      ["expiresAt", null],
    ]);

    // Distinct order & includedKeys: included keys not in `order` sort alphabetically after ranked keys.
    const customOrder = ["status", "id"] as const;
    const customIncluded = ["zebra", "id", "alpha", "status"] as const;
    const distinctPayload = {
      zebra: "z",
      alpha: "a",
      id: "1",
      status: "ok",
      hidden: "no",
    };
    expect(orderedEntries(distinctPayload, customOrder, undefined, customIncluded)).toEqual([
      ["status", "ok"],
      ["id", "1"],
      ["alpha", "a"],
      ["zebra", "z"],
    ]);

    // Empty includedKeys always yields an empty list.
    expect(orderedEntries(distinctPayload, customOrder, undefined, [])).toEqual([]);
  });

  it("falls back to alphabetical sorting when order is omitted or empty", () => {
    const twoKeys = { beta: 2, alpha: 1 };
    expect(orderedEntries(twoKeys)).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ]);
    expect(orderedEntries({ alpha: 1, beta: 2 }, [])).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ]);

    const manyKeys = { delta: 4, alpha: 1, charlie: 3, bravo: 2 };
    expect(orderedEntries(manyKeys, [])).toEqual([
      ["alpha", 1],
      ["bravo", 2],
      ["charlie", 3],
      ["delta", 4],
    ]);
  });

  it("matches baseline identically across edge cases (duplicates, prototype keys, non-enumerable, null-proto)", () => {
    const dupOrder = ["b", "a", "b"] as const;
    const withProto: Record<string, unknown> = Object.assign(Object.create({ inherited: "nope" }), {
      a: 1,
      b: 2,
      c: 3,
    });
    Object.defineProperty(withProto, "nonEnum", { value: "hidden", enumerable: false });

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.z = 1;
    nullProto.a = 2;
    nullProto.m = 3;

    const protoKeysOrder = ["toString", "inherited", "nonEnum", "b", "a"] as const;

    const cases: Array<{
      value: Record<string, unknown>;
      order?: readonly string[];
      omittedKey?: string;
      includedKeys?: readonly string[];
    }> = [
      { value: {} },
      { value: { a: 1 } },
      { value: { b: 2, a: 1 } },
      { value: { b: 2, a: 1 }, order: ["b", "a"] },
      { value: { b: 2, a: 1 }, order: ["a", "b"] },
      { value: { a: 1, b: 2, c: 3 }, order: dupOrder, includedKeys: dupOrder },
      { value: withProto, order: protoKeysOrder, includedKeys: protoKeysOrder },
      { value: withProto, order: protoKeysOrder },
      { value: nullProto, order: ["m", "a"] },
      { value: nullProto, order: ["m", "a"], includedKeys: ["m", "a"] },
      { value: nullProto, order: ["m"], omittedKey: "m" },
    ];

    for (const c of cases) {
      const expected = baselineOrderedEntries(c.value, c.order, c.omittedKey, c.includedKeys);
      const actual = orderedEntries(c.value, c.order, c.omittedKey, c.includedKeys);
      expect(actual).toEqual(expected);
    }
  });
});

describe("published Paseo tool-call detail entry", () => {
  it("preserves the 0.11.4 runtime export and types at the old subpath", () => {
    const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
    const compiler = fileURLToPath(
      new URL("../../../../node_modules/typescript/bin/tsc", import.meta.url),
    );
    const fixture = mkdtempSync(path.join(tmpdir(), "paseo-tool-call-detail-"));
    try {
      copyFileSync(path.join(packageRoot, "package.json"), path.join(fixture, "package.json"));
      symlinkSync(
        path.join(packageRoot, "../../node_modules"),
        path.join(fixture, "node_modules"),
        "junction",
      );
      // Build only the two entries and what they import, with the package's own
      // compiler options, so the published layout under dist/ stays the same.
      writeFileSync(
        path.join(fixture, "tsconfig.json"),
        JSON.stringify({
          extends: path.join(packageRoot, "tsconfig.json"),
          compilerOptions: { outDir: path.join(fixture, "dist"), incremental: false },
          files: [
            path.join(packageRoot, "src/paseo-tool-call-detail.ts"),
            path.join(packageRoot, "src/paseo-tool-presentation/index.ts"),
          ],
          include: [],
        }),
      );
      execFileSync(process.execPath, [compiler, "-p", path.join(fixture, "tsconfig.json")], {
        stdio: "pipe",
      });
      writeFileSync(
        path.join(fixture, "consumer.mts"),
        `
import { strict as assert } from "node:assert";
import {
  buildPaseoToolDetailSections,
  type PaseoToolDetailField,
  type PaseoToolDetailSection,
} from "@getpaseo/protocol/paseo-tool-call-detail";
import { buildPaseoToolDetailSections as current } from "@getpaseo/protocol/paseo-tool-presentation/index";
const field: PaseoToolDetailField = { label: "Agent", value: "agt_123" };
const sections: PaseoToolDetailSection[] = [
  { kind: "prose", title: "Prompt", text: "Hello" },
  { kind: "fields", title: "Details", fields: [field] },
];
const build: (toolName: string, input: unknown, output: unknown) => PaseoToolDetailSection[] | null = buildPaseoToolDetailSections;
assert.equal(build, current);
assert.deepEqual(build("mcp__paseo__send_agent_prompt", { prompt: "Hello", agentId: "agt_123" }, undefined), sections);
`,
      );
      execFileSync(
        process.execPath,
        [
          compiler,
          path.join(fixture, "consumer.mts"),
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          "--target",
          "ES2020",
          "--strict",
          "--skipLibCheck",
        ],
        { stdio: "inherit" },
      );
      expect(
        execFileSync(process.execPath, [path.join(fixture, "consumer.mjs")], { encoding: "utf8" }),
      ).toBe("");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 30_000);

  it("formats detached/subscribe create_agent fields and subscription management tools", () => {
    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__create_agent",
        {
          title: "Independent Worker",
          provider: "codex/gpt-5.4",
          detached: true,
          subscribe: true,
        },
        { agentId: "agt_999", status: "idle", detached: true, subscribed: true },
      ),
    ).toEqual([
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Title", value: "Independent Worker" },
          { label: "Provider", value: "codex/gpt-5.4" },
          { label: "Detached", value: "Yes" },
          { label: "Subscribe", value: "Yes" },
        ],
      },
      {
        kind: "fields",
        title: "Result",
        fields: [
          { label: "Agent", value: "agt_999" },
          { label: "Status", value: "idle" },
          { label: "Detached", value: "Yes" },
          { label: "Subscribed", value: "Yes" },
        ],
      },
    ]);

    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__subscribe_agent",
        { agentId: "agt_999", serverId: "srv_remote" },
        { targetStatus: "running", targetWaitingOn: 1 },
      ),
    ).toEqual([
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Agent", value: "agt_999" },
          { label: "Host", value: "srv_remote" },
        ],
      },
      {
        kind: "fields",
        title: "Result",
        fields: [
          { label: "Status", value: "running" },
          { label: "Waiting on", value: "1" },
        ],
      },
    ]);

    expect(
      buildPaseoToolDetailSections(
        "mcp__paseo__unsubscribe_agent",
        { agentId: "agt_999", serverId: "srv_remote" },
        { unsubscribed: true, agentId: "agt_999", serverId: "srv_remote" },
      ),
    ).toEqual([
      {
        kind: "fields",
        title: "Details",
        fields: [
          { label: "Agent", value: "agt_999" },
          { label: "Host", value: "srv_remote" },
        ],
      },
      {
        kind: "fields",
        title: "Result",
        fields: [
          { label: "Agent", value: "agt_999" },
          { label: "Host", value: "srv_remote" },
          { label: "Unsubscribed", value: "Yes" },
        ],
      },
    ]);
  });
});
