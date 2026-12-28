import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

import { preapprovedMcpTools } from "../../tool-policy.js";

const PermissionActionSchema = z.enum(["ask", "allow", "deny"]);
const PermissionRuleSchema = z.union([
  PermissionActionSchema,
  z.record(z.string(), PermissionActionSchema),
]);

// OpenCode Config.permission, maintained against @opencode-ai/sdk 1.14.46.
export const OpenCodeProviderOptionsSchema = z
  .object({
    // Composer control: approves permission prompts without asking.
    auto_accept: z.boolean().optional(),
    permission: z
      .union([
        PermissionActionSchema,
        z
          .object({
            read: PermissionRuleSchema.optional(),
            edit: PermissionRuleSchema.optional(),
            glob: PermissionRuleSchema.optional(),
            grep: PermissionRuleSchema.optional(),
            list: PermissionRuleSchema.optional(),
            bash: PermissionRuleSchema.optional(),
            task: PermissionRuleSchema.optional(),
            external_directory: PermissionRuleSchema.optional(),
            todowrite: PermissionActionSchema.optional(),
            question: PermissionActionSchema.optional(),
            webfetch: PermissionActionSchema.optional(),
            websearch: PermissionActionSchema.optional(),
            codesearch: PermissionActionSchema.optional(),
            repo_clone: PermissionRuleSchema.optional(),
            repo_overview: PermissionRuleSchema.optional(),
            lsp: PermissionRuleSchema.optional(),
            doom_loop: PermissionActionSchema.optional(),
            skill: PermissionRuleSchema.optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict() satisfies z.ZodType<ProviderOptions>;

export type OpenCodeProviderOptions = z.infer<typeof OpenCodeProviderOptionsSchema>;

export interface OpenCodePermissionRule {
  permission: string;
  pattern: string;
  action: "ask" | "allow" | "deny";
}

/** The session ruleset. OpenCode takes the last matching rule, so what Paseo adds goes last. */
export function buildOpenCodePermissionRules(
  options: OpenCodeProviderOptions | undefined,
  toolPolicy: ToolPolicy | undefined,
): OpenCodePermissionRule[] | undefined {
  const rules = [
    ...authoredPermissionRules(options?.permission),
    ...preapprovedMcpTools(toolPolicy).map((grant) => ({
      permission: `${grant.server}_${grant.tool}`,
      pattern: "*",
      action: "allow" as const,
    })),
  ];
  // Rejecting an open question ends the OpenCode turn, so when nobody can answer, it cannot ask.
  if (toolPolicy?.unmatched === "deny") {
    rules.push({ permission: "question", pattern: "*", action: "deny" });
  }
  return rules.length > 0 ? rules : undefined;
}

function authoredPermissionRules(
  permission: OpenCodeProviderOptions["permission"],
): OpenCodePermissionRule[] {
  if (typeof permission === "string") {
    return [{ permission: "*", pattern: "*", action: permission }];
  }
  if (!permission || typeof permission !== "object" || Array.isArray(permission)) return [];
  return Object.entries(permission).flatMap(([name, rule]) => {
    if (typeof rule === "string") {
      return [{ permission: name, pattern: "*", action: rule }];
    }
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return [];
    return Object.entries(rule).flatMap(([pattern, action]) =>
      typeof action === "string" ? [{ permission: name, pattern, action }] : [],
    );
  });
}
