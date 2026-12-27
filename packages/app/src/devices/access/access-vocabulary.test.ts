import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/resources/en";

const REPO_ROOT = path.resolve(__dirname, "../../../../..");

interface RetiredTerm {
  readonly label: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * Retired terms from the canonical access vocabulary (preferred words vs. retired words).
 * Keep this list in sync with the access surfaces across the app, CLI, host, and docs.
 */
const CORE_RETIRED_TERMS: readonly RetiredTerm[] = [
  { label: "daemon password", pattern: /\bdaemon passwords?\b/i, replacement: "host password" },
  { label: "pairing link", pattern: /\bpairing links?\b/i, replacement: "invite link" },
  { label: "pairing invitation", pattern: /\bpairing invitations?\b/i, replacement: "invite" },
  { label: "invitation", pattern: /\binvitations?\b/i, replacement: "invite" },
  { label: "paired device", pattern: /\bpaired devices?\b/i, replacement: "signed-in device" },
  { label: "protected mode", pattern: /\bprotected mode\b/i, replacement: "access control" },
  { label: "device key", pattern: /\bdevice keys?\b/i, replacement: "saved sign-in" },
  {
    label: "device credential",
    pattern: /\bdevice credentials?\b/i,
    replacement: "saved sign-in",
  },
  {
    label: "enroll/enrolled",
    pattern: /\benroll(?:ed|ing|s|ment)?\b/i,
    replacement: "signed in / saved sign-in",
  },
  { label: "Shared access", pattern: /\bshared access\b/i, replacement: "Accounts" },
  { label: "people", pattern: /\bpeople\b/i, replacement: "accounts" },
  { label: "login", pattern: /\blogins?\b/i, replacement: "sign-in" },
  { label: "relay latch", pattern: /\brelay latch\b/i, replacement: "invite-only relay" },
  {
    label: "relay requirement",
    pattern: /\brelay requirement\b/i,
    replacement: "invite-only relay",
  },
  { label: "pairing required", pattern: /\bpairing required\b/i, replacement: "invite required" },
  {
    label: "no pairing required",
    pattern: /\bno pairing required\b/i,
    replacement: "no sign-in required",
  },
  { label: "open access", pattern: /\bopen access\b/i, replacement: "no sign-in required" },
];

const APP_EXTRA_RETIRED_TERMS: readonly RetiredTerm[] = [
  { label: "credential", pattern: /\bcredentials?\b/i, replacement: "saved sign-in" },
  { label: "client", pattern: /\bclients?\b/i, replacement: "device" },
  { label: "user", pattern: /\busers?\b/i, replacement: "account / Collaborator" },
];

const DOC_ROLE_RETIRED_TERMS: readonly RetiredTerm[] = [
  { label: "operator/viewer", pattern: /\b(?:operator|viewer)\b/i, replacement: "Collaborator" },
];

function collectStrings(value: unknown, prefix: string): Array<{ key: string; text: string }> {
  if (typeof value === "string") {
    return [{ key: prefix, text: value }];
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const entries: Array<{ key: string; text: string }> = [];
  for (const [k, v] of Object.entries(value)) {
    entries.push(...collectStrings(v, prefix ? `${prefix}.${k}` : k));
  }
  return entries;
}

function findRetiredTerms(
  text: string,
  terms: readonly RetiredTerm[],
): Array<{ label: string; match: string; replacement: string }> {
  const hits: Array<{ label: string; match: string; replacement: string }> = [];
  for (const term of terms) {
    const match = text.match(term.pattern);
    if (match) {
      hits.push({ label: term.label, match: match[0], replacement: term.replacement });
    }
  }
  return hits;
}

/**
 * Extracts quoted string literals that look like user-facing copy (contain whitespace or sentence
 * punctuation) from a TypeScript source file, ignoring comments, imports, and SQL statements.
 */
function extractUserFacingLiterals(source: string): Array<{ line: number; text: string }> {
  // Strip block and line comments first so comments explaining internal mechanics are ignored.
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  const results: Array<{ line: number; text: string }> = [];
  const lines = withoutComments.split("\n");
  const literalPattern = /(["'`])((?:\\.|(?!\1)[^\\\n])+)\1/g;

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? "";
    if (/^\s*import\b/.test(lineText)) continue;
    for (const match of lineText.matchAll(literalPattern)) {
      const text = match[2] ?? "";
      // Check multi-word copy plus standalone ALL-CAPS headings (e.g. CLI table headers like
      // "INVITATION"), while ignoring lowercase code identifiers, env vars, and SQL clauses.
      const isUppercaseHeading = /^[A-Z]{4,}$/.test(text);
      if (!text.includes(" ") && !isUppercaseHeading) continue;
      if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|FROM|WHERE|VALUES)\b/.test(text)) {
        continue;
      }
      results.push({ line: i + 1, text });
    }
  }
  return results;
}

/**
 * Strips fenced code blocks, inline code spans, heading `{#anchor}` markers, and Markdown link
 * URL targets (keeping visible link text) so identifiers and preserved anchors do not match.
 */
function stripMarkdownCodeAndAnchors(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ""))
    .replace(/`[^`\n]+`/g, "")
    .replace(/\{#[^}]+\}/g, "")
    .replace(/\]\([^)]+\)/g, "]");
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

describe("access vocabulary (retired words check)", () => {
  it("keeps app English access, devices, password, refusal, and pairing strings free of retired words", () => {
    // Documented intentional exceptions:
    // - `devices.invite.capabilityHostUserStatement`: OS user of the host machine ("the host's own user").
    // - `pairing.connectionMethods.remoteSsh.description`: refers to the desktop SSH client program.
    const allowlist = new Map<string, readonly string[]>([
      ["devices.invite.capabilityHostUserStatement", ["user"]],
      ["pairing.connectionMethods.remoteSsh.description", ["client"]],
    ]);

    const entries = [
      ...collectStrings(en.devices, "devices"),
      ...collectStrings(en.hostRefusal, "hostRefusal"),
      ...collectStrings(en.pairing, "pairing"),
      {
        key: "onboarding.install.npm.getPairingLink",
        text: en.onboarding.install.npm.getPairingLink,
      },
      {
        key: "providerUsage.loginRejected",
        text: en.providerUsage.loginRejected,
      },
      {
        key: "providerUsage.loginExpired",
        text: en.providerUsage.loginExpired,
      },
    ];

    const terms = [...CORE_RETIRED_TERMS, ...APP_EXTRA_RETIRED_TERMS];
    const violations: string[] = [];

    for (const { key, text } of entries) {
      const allowed = allowlist.get(key) ?? [];
      for (const hit of findRetiredTerms(text, terms)) {
        if (allowed.includes(hit.label)) continue;
        violations.push(`${key}: found "${hit.match}" (use ${hit.replacement}) in "${text}"`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps CLI access and host-password user-facing strings free of retired words", () => {
    const files = [
      "packages/cli/src/commands/access/index.ts",
      "packages/cli/src/commands/access/commands.ts",
      "packages/cli/src/commands/access/control.ts",
      "packages/cli/src/commands/access/sign-in-text.ts",
      "packages/cli/src/commands/daemon/index.ts",
      "packages/cli/src/commands/daemon/set-password.ts",
      "packages/cli/src/utils/client.ts",
    ];

    const violations: string[] = [];
    for (const relPath of files) {
      const literals = extractUserFacingLiterals(readRepoFile(relPath));
      for (const { line, text } of literals) {
        for (const hit of findRetiredTerms(text, CORE_RETIRED_TERMS)) {
          violations.push(
            `${relPath}:${line}: found "${hit.match}" (use ${hit.replacement}) in "${text}"`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps host access and password error/refusal messages free of retired words", () => {
    const files = [
      "packages/server/src/server/access/index.ts",
      "packages/server/src/server/access/internal/store.ts",
      "packages/server/src/server/auth/daemon-password-store.ts",
    ];

    const violations: string[] = [];
    for (const relPath of files) {
      const literals = extractUserFacingLiterals(readRepoFile(relPath));
      for (const { line, text } of literals) {
        for (const hit of findRetiredTerms(text, CORE_RETIRED_TERMS)) {
          violations.push(
            `${relPath}:${line}: found "${hit.match}" (use ${hit.replacement}) in "${text}"`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps access documentation free of retired words", () => {
    // Public access doc is user-facing: ban `client` as well as core retired terms and old role names.
    const publicAccessDoc = stripMarkdownCodeAndAnchors(
      readRepoFile("public-docs/server/access-and-permissions.md"),
    );
    const publicDocViolations: string[] = [];
    const publicTerms = [
      ...CORE_RETIRED_TERMS,
      ...DOC_ROLE_RETIRED_TERMS,
      { label: "client", pattern: /\bclients?\b/i, replacement: "device" },
    ];
    for (const [idx, line] of publicAccessDoc.split("\n").entries()) {
      for (const hit of findRetiredTerms(line, publicTerms)) {
        publicDocViolations.push(
          `public-docs/server/access-and-permissions.md:${idx + 1}: found "${hit.match}" (use ${hit.replacement})`,
        );
      }
    }
    expect(publicDocViolations).toEqual([]);

    // Internal permissions doc allows "Hub enrollment" (Hub-specific protocol term, not device sign-in).
    const internalDoc = stripMarkdownCodeAndAnchors(readRepoFile("docs/permissions.md"));
    const internalViolations: string[] = [];
    const internalTerms = [...CORE_RETIRED_TERMS, ...DOC_ROLE_RETIRED_TERMS];
    for (const [idx, line] of internalDoc.split("\n").entries()) {
      for (const hit of findRetiredTerms(line, internalTerms)) {
        if (hit.label === "enroll/enrolled" && /\bHub enrollment\b/i.test(line)) continue;
        internalViolations.push(
          `docs/permissions.md:${idx + 1}: found "${hit.match}" (use ${hit.replacement})`,
        );
      }
    }
    expect(internalViolations).toEqual([]);

    // CLI reference doc: scan the entire `paseo access` entry block and the `set-password` row.
    const rawCliDoc = readRepoFile("public-docs/reference/cli.md");
    const rawCliLines = rawCliDoc.split("\n");
    const accessBlockStart = rawCliLines.findIndex((line) =>
      line.startsWith(":::entry[`paseo access "),
    );
    expect(accessBlockStart).toBeGreaterThanOrEqual(0);
    const accessBlockEnd = rawCliLines.findIndex(
      (line, idx) => idx > accessBlockStart && line.trim() === ":::",
    );
    expect(accessBlockEnd).toBeGreaterThan(accessBlockStart);

    const cliAccessLines: Array<{ num: number; text: string }> = [];
    for (let i = accessBlockStart; i <= accessBlockEnd; i += 1) {
      cliAccessLines.push({ num: i + 1, text: rawCliLines[i] ?? "" });
    }
    for (let i = 0; i < rawCliLines.length; i += 1) {
      const line = rawCliLines[i] ?? "";
      if (line.includes("paseo daemon set-password")) {
        cliAccessLines.push({ num: i + 1, text: line });
      }
    }
    const cliViolations: string[] = [];
    for (const { num, text } of cliAccessLines) {
      const cleaned = stripMarkdownCodeAndAnchors(text);
      for (const hit of findRetiredTerms(cleaned, CORE_RETIRED_TERMS)) {
        cliViolations.push(
          `public-docs/reference/cli.md:${num}: found "${hit.match}" (use ${hit.replacement})`,
        );
      }
    }
    expect(cliViolations).toEqual([]);
  });
});
