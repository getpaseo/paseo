/**
 * `on_conflict`: what a start does when its key already has a run. The TypeScript builder, the
 * workflow file compiler and IR validation all read it here.
 */

export const ACTIVE_CONFLICT_RULES = ["keep", "queue", "replace"] as const;
export const SUCCESS_CONFLICT_RULES = ["keep", "replace"] as const;

export type ActiveConflictRule = (typeof ACTIVE_CONFLICT_RULES)[number];
export type SuccessConflictRule = (typeof SUCCESS_CONFLICT_RULES)[number];

/** As authored, on a workflow or a trigger. An absent rule is inherited. */
export interface ConflictPolicyIR {
  /** For a key held by a `running`, `waiting` or `paused` run. */
  readonly active?: ActiveConflictRule;
  /** For a key whose latest finished run succeeded. */
  readonly success?: SuccessConflictRule;
}

/** What a caller of a workflow may override: it cannot touch a run that is still going. */
export interface CallConflictPolicyIR {
  readonly success?: SuccessConflictRule;
}

export type ConflictPolicy = Required<ConflictPolicyIR>;

const DEFAULT_CONFLICT_POLICY: ConflictPolicy = { active: "keep", success: "replace" };

/** Reports a bad rule at the compiler's own path. `field` is empty for the whole `on_conflict`. */
export type RefuseConflictPolicy = (field: string, message: string) => never;

export function readConflictPolicy(raw: unknown, refuse: RefuseConflictPolicy): ConflictPolicyIR {
  if (raw === "replace") {
    return { active: "replace", success: "replace" };
  }
  if (!isRecord(raw)) {
    return refuse("", 'on_conflict must be "replace" or set "active" and "success"');
  }
  for (const field of Object.keys(raw)) {
    if (field !== "active" && field !== "success") {
      return refuse(field, `unknown on_conflict rule "${field}"`);
    }
  }
  const active = readRule(raw, "active", ACTIVE_CONFLICT_RULES, refuse);
  const success = readRule(raw, "success", SUCCESS_CONFLICT_RULES, refuse);
  return {
    ...(active === undefined ? {} : { active }),
    ...(success === undefined ? {} : { success }),
  };
}

export function readCallConflictPolicy(
  raw: unknown,
  refuse: RefuseConflictPolicy,
): CallConflictPolicyIR {
  if (!isRecord(raw) || Object.keys(raw).some((field) => field !== "success")) {
    return refuse("", 'a call can override "success" only: on_conflict: { success: replace }');
  }
  const success = readRule(raw, "success", SUCCESS_CONFLICT_RULES, refuse);
  return success === undefined ? {} : { success };
}

/** Later overrides win, rule by rule. */
export function mergeConflictPolicy(
  ...overrides: readonly (ConflictPolicyIR | undefined)[]
): ConflictPolicy {
  let policy = DEFAULT_CONFLICT_POLICY;
  for (const override of overrides) {
    policy = {
      active: override?.active ?? policy.active,
      success: override?.success ?? policy.success,
    };
  }
  return policy;
}

/** Why the rules cannot hold together, if they cannot. */
export function conflictPolicyRefusal(policy: ConflictPolicy): string | undefined {
  if (policy.active === "queue" && policy.success === "keep") {
    // The queued run would start after a success it was told to reuse.
    return 'on_conflict cannot combine active: "queue" with success: "keep"';
  }
  return undefined;
}

function readRule<Rule extends string>(
  raw: Readonly<Record<string, unknown>>,
  field: string,
  rules: readonly Rule[],
  refuse: RefuseConflictPolicy,
): Rule | undefined {
  const value = raw[field];
  if (value === undefined) {
    return undefined;
  }
  if ((rules as readonly unknown[]).includes(value)) {
    return value as Rule;
  }
  const given = JSON.stringify(value);
  return refuse(field, `on_conflict ${field} cannot be ${given}; use one of: ${rules.join(", ")}`);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
