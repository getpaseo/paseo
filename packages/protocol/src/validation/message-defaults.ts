import {
  AGENT_SNAPSHOT_DEFAULTS,
  SESSION_INBOUND_DEFAULTS,
  SESSION_OUTBOUND_DEFAULTS,
} from "../generated/validation/message-defaults.js";

export type DefaultsLiteral = string | number | boolean;

export type DefaultsNode =
  | { readonly k: "d"; readonly v: unknown; readonly i?: DefaultsNode }
  | { readonly k: "p"; readonly v: unknown; readonly i?: DefaultsNode }
  | { readonly k: "f"; readonly from: string }
  | { readonly k: "o"; readonly p: Readonly<Record<string, DefaultsNode>> }
  | { readonly k: "a"; readonly e: DefaultsNode }
  | { readonly k: "r"; readonly e: DefaultsNode }
  | {
      readonly k: "m";
      readonly b: readonly {
        readonly m: Readonly<Record<string, DefaultsLiteral>>;
        readonly n: DefaultsNode;
      }[];
    }
  | { readonly k: "s"; readonly s: readonly DefaultsNode[] };

interface CompiledMatchBranch {
  readonly keys: readonly string[];
  readonly values: readonly DefaultsLiteral[];
  readonly n: CompiledNode;
}

type CompiledNode =
  | {
      readonly k: "d";
      readonly v: unknown;
      readonly needsClone: boolean;
      readonly i: CompiledNode | null;
    }
  | {
      readonly k: "p";
      readonly v: unknown;
      readonly needsClone: boolean;
      readonly i: CompiledNode | null;
    }
  | { readonly k: "f"; readonly from: string }
  | { readonly k: "o1"; readonly key: string; readonly child: CompiledNode }
  | {
      readonly k: "o";
      readonly keys: readonly string[];
      readonly children: readonly CompiledNode[];
    }
  | { readonly k: "a"; readonly e: CompiledNode }
  | { readonly k: "r"; readonly e: CompiledNode }
  | { readonly k: "s"; readonly s: readonly CompiledNode[] }
  | {
      readonly k: "m1";
      readonly key: string;
      readonly val: DefaultsLiteral;
      readonly n: CompiledNode;
    }
  | {
      readonly k: "md";
      readonly key: string;
      readonly map: ReadonlyMap<DefaultsLiteral, CompiledNode>;
    }
  | {
      readonly k: "mm";
      readonly key: string;
      readonly map: ReadonlyMap<DefaultsLiteral, readonly CompiledMatchBranch[]>;
    }
  | { readonly k: "ml"; readonly branches: readonly CompiledMatchBranch[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMutableDefault(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

function cloneDefaultValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) return [];
    const copy: unknown[] = [];
    for (let i = 0; i < len; i++) {
      copy.push(cloneDefaultValue(value[i]));
    }
    return copy;
  }
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      copy[key] = cloneDefaultValue(value[key]);
    }
    return copy;
  }
  return value;
}

const compiledNodeCache = new WeakMap<DefaultsNode, CompiledNode>();

interface RawMatchBranch {
  readonly m: Readonly<Record<string, DefaultsLiteral>>;
  readonly n: DefaultsNode;
}

function extractMatchEntries(
  match: Readonly<Record<string, DefaultsLiteral>>,
  omitKey: string | null,
): { keys: string[]; values: DefaultsLiteral[] } {
  const keys: string[] = [];
  const values: DefaultsLiteral[] = [];
  for (const key in match) {
    if (!Object.hasOwn(match, key) || key === omitKey) continue;
    keys.push(key);
    values.push(match[key]!);
  }
  return { keys, values };
}

function findBestDiscriminatorKey(branches: readonly RawMatchBranch[]): string | null {
  // Find a discriminator key common to all branches with the highest cardinality.
  // Skip any key that has a NaN literal because Map uses SameValueZero while === does not match NaN.
  const firstMatch = branches[0]!.m;
  let bestKey: string | null = null;
  let bestDistinct = 0;
  for (const key in firstMatch) {
    if (!Object.hasOwn(firstMatch, key)) continue;
    const distinct = new Set<DefaultsLiteral>();
    let usable = true;
    for (let i = 0; i < branches.length; i++) {
      const match = branches[i]!.m;
      if (!Object.hasOwn(match, key)) {
        usable = false;
        break;
      }
      const lit = match[key]!;
      if (typeof lit === "number" && Number.isNaN(lit)) {
        usable = false;
        break;
      }
      distinct.add(lit);
    }
    if (usable && distinct.size > bestDistinct) {
      bestKey = key;
      bestDistinct = distinct.size;
    }
  }
  return bestKey;
}

function allBranchesHaveSingleKey(branches: readonly RawMatchBranch[]): boolean {
  for (let i = 0; i < branches.length; i++) {
    const match = branches[i]!.m;
    let count = 0;
    for (const key in match) {
      if (Object.hasOwn(match, key)) count++;
    }
    if (count !== 1) return false;
  }
  return true;
}

function compileIndexedMatch(branches: readonly RawMatchBranch[], discKey: string): CompiledNode {
  if (allBranchesHaveSingleKey(branches)) {
    const map = new Map<DefaultsLiteral, CompiledNode>();
    for (let i = 0; i < branches.length; i++) {
      const branch = branches[i]!;
      const lit = branch.m[discKey]!;
      if (!map.has(lit)) {
        map.set(lit, compileNode(branch.n));
      }
    }
    return { k: "md", key: discKey, map };
  }

  const map = new Map<DefaultsLiteral, CompiledMatchBranch[]>();
  for (let i = 0; i < branches.length; i++) {
    const branch = branches[i]!;
    const lit = branch.m[discKey]!;
    const { keys, values } = extractMatchEntries(branch.m, discKey);
    const compiledBranch: CompiledMatchBranch = { keys, values, n: compileNode(branch.n) };
    const bucket = map.get(lit);
    if (bucket === undefined) {
      map.set(lit, [compiledBranch]);
    } else {
      bucket.push(compiledBranch);
    }
  }
  return { k: "mm", key: discKey, map };
}

function compileMatchNode(branches: readonly RawMatchBranch[]): CompiledNode {
  const len = branches.length;
  if (len === 0) {
    return { k: "ml", branches: [] };
  }

  if (len === 1) {
    const branch = branches[0]!;
    const { keys, values } = extractMatchEntries(branch.m, null);
    const compiledTarget = compileNode(branch.n);
    if (keys.length === 1) {
      return { k: "m1", key: keys[0]!, val: values[0]!, n: compiledTarget };
    }
    return { k: "ml", branches: [{ keys, values, n: compiledTarget }] };
  }

  const bestKey = findBestDiscriminatorKey(branches);
  if (bestKey !== null) {
    return compileIndexedMatch(branches, bestKey);
  }

  const compiledBranches: CompiledMatchBranch[] = [];
  for (let i = 0; i < len; i++) {
    const branch = branches[i]!;
    const { keys, values } = extractMatchEntries(branch.m, null);
    compiledBranches.push({ keys, values, n: compileNode(branch.n) });
  }
  return { k: "ml", branches: compiledBranches };
}

function compileNodeUncached(node: DefaultsNode): CompiledNode {
  switch (node.k) {
    case "d":
      return {
        k: "d",
        v: node.v,
        needsClone: isMutableDefault(node.v),
        i: node.i ? compileNode(node.i) : null,
      };
    case "p":
      return {
        k: "p",
        v: node.v,
        needsClone: isMutableDefault(node.v),
        i: node.i ? compileNode(node.i) : null,
      };
    case "f":
      return { k: "f", from: node.from };
    case "o": {
      const keys: string[] = [];
      const children: CompiledNode[] = [];
      for (const key in node.p) {
        if (!Object.hasOwn(node.p, key)) continue;
        keys.push(key);
        children.push(compileNode(node.p[key]!));
      }
      if (keys.length === 1) {
        const child = children[0]!;
        if (child.k !== "d" && child.k !== "p" && child.k !== "f") {
          return { k: "o1", key: keys[0]!, child };
        }
      }
      return { k: "o", keys, children };
    }
    case "a":
      return { k: "a", e: compileNode(node.e) };
    case "r":
      return { k: "r", e: compileNode(node.e) };
    case "s": {
      const steps = node.s;
      const compiledSteps: CompiledNode[] = [];
      for (let i = 0; i < steps.length; i++) {
        compiledSteps.push(compileNode(steps[i]!));
      }
      return { k: "s", s: compiledSteps };
    }
    case "m":
      return compileMatchNode(node.b);
  }
}

function compileNode(node: DefaultsNode): CompiledNode {
  const cached = compiledNodeCache.get(node);
  if (cached !== undefined) return cached;
  const compiled = compileNodeUncached(node);
  compiledNodeCache.set(node, compiled);
  return compiled;
}

function applyMatchBranches(
  value: Record<string, unknown>,
  branches: readonly CompiledMatchBranch[],
): unknown {
  for (let i = 0; i < branches.length; i++) {
    const branch = branches[i]!;
    const keys = branch.keys;
    const values = branch.values;
    let matched = true;
    for (let j = 0; j < keys.length; j++) {
      if (value[keys[j]!] !== values[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return applyCompiledNode(value, branch.n);
    }
  }
  return value;
}

function materializeDefault(node: Extract<CompiledNode, { readonly k: "d" | "p" }>): unknown {
  const seeded = node.needsClone ? cloneDefaultValue(node.v) : node.v;
  if (node.k === "p" && node.i !== null) {
    return applyCompiledNode(seeded, node.i);
  }
  return seeded;
}

function applyObjectDefaults(
  value: Record<string, unknown>,
  keys: readonly string[],
  children: readonly CompiledNode[],
): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const child = children[i]!;
    const current = value[key];
    if (child.k === "f") {
      const fallback = current === undefined || current === null ? value[child.from] : undefined;
      if (fallback !== undefined) {
        if (!next) next = { ...value };
        next[key] = fallback;
      }
      continue;
    }
    if (current === undefined) {
      if (child.k === "d" || child.k === "p") {
        if (!next) next = { ...value };
        next[key] = materializeDefault(child);
      }
      continue;
    }
    if (child.k === "d" || child.k === "p") {
      if (child.i === null) continue;
      const updated = applyCompiledNode(current, child.i);
      if (updated !== current) {
        if (!next) next = { ...value };
        next[key] = updated;
      }
      continue;
    }
    const updated = applyCompiledNode(current, child);
    if (updated !== current) {
      if (!next) next = { ...value };
      next[key] = updated;
    }
  }
  return next ?? value;
}

function applyArrayDefaults(value: unknown[], element: CompiledNode): unknown[] {
  let next: unknown[] | null = null;
  for (let i = 0; i < value.length; i++) {
    const current = value[i];
    const updated = applyCompiledNode(current, element);
    if (updated !== current) {
      if (!next) next = value.slice();
      next[i] = updated;
    }
  }
  return next ?? value;
}

function applyRecordDefaults(
  value: Record<string, unknown>,
  element: CompiledNode,
): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const current = value[key];
    const updated = applyCompiledNode(current, element);
    if (updated !== current) {
      if (!next) next = { ...value };
      next[key] = updated;
    }
  }
  return next ?? value;
}

function applySingleObjectProp(
  value: Record<string, unknown>,
  key: string,
  child: CompiledNode,
): Record<string, unknown> {
  const current = value[key];
  if (current === undefined) return value;
  const updated = applyCompiledNode(current, child);
  return updated === current ? value : { ...value, [key]: updated };
}

function applyDirectMatch(
  value: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<DefaultsLiteral, CompiledNode>,
): unknown {
  const disc = value[key];
  if (disc === undefined) return value;
  const target = map.get(disc as DefaultsLiteral);
  return target !== undefined ? applyCompiledNode(value, target) : value;
}

function applyIndexedMatch(
  value: Record<string, unknown>,
  key: string,
  map: ReadonlyMap<DefaultsLiteral, readonly CompiledMatchBranch[]>,
): unknown {
  const disc = value[key];
  if (disc === undefined) return value;
  const branches = map.get(disc as DefaultsLiteral);
  return branches !== undefined ? applyMatchBranches(value, branches) : value;
}

function applySequenceDefaults(value: unknown, steps: readonly CompiledNode[]): unknown {
  let current = value;
  for (let i = 0; i < steps.length; i++) {
    current = applyCompiledNode(current, steps[i]!);
  }
  return current;
}

function applyDefaultLeaf(
  value: unknown,
  node: Extract<CompiledNode, { readonly k: "d" | "p" }>,
): unknown {
  if (value === undefined) return materializeDefault(node);
  return node.i !== null ? applyCompiledNode(value, node.i) : value;
}

function applyCompiledNode(value: unknown, node: CompiledNode): unknown {
  switch (node.k) {
    case "a":
      return Array.isArray(value) ? applyArrayDefaults(value, node.e) : value;
    case "d":
    case "p":
      return applyDefaultLeaf(value, node);
    case "s":
      return applySequenceDefaults(value, node.s);
    case "f":
      return value;
  }
  if (!isRecord(value)) return value;
  switch (node.k) {
    case "o1":
      return applySingleObjectProp(value, node.key, node.child);
    case "o":
      return applyObjectDefaults(value, node.keys, node.children);
    case "m1":
      return value[node.key] === node.val ? applyCompiledNode(value, node.n) : value;
    case "md":
      return applyDirectMatch(value, node.key, node.map);
    case "mm":
      return applyIndexedMatch(value, node.key, node.map);
    case "ml":
      return applyMatchBranches(value, node.branches);
    case "r":
      return applyRecordDefaults(value, node.e);
  }
}

function compileDefaultsTable(
  table: Readonly<Record<string, DefaultsNode>>,
): ReadonlyMap<string, CompiledNode> {
  const map = new Map<string, CompiledNode>();
  for (const key in table) {
    if (!Object.hasOwn(table, key)) continue;
    const node = table[key];
    if (node) {
      map.set(key, compileNode(node));
    }
  }
  return map;
}

const COMPILED_AGENT_SNAPSHOT_DEFAULTS: CompiledNode | null = AGENT_SNAPSHOT_DEFAULTS
  ? compileNode(AGENT_SNAPSHOT_DEFAULTS)
  : null;

const COMPILED_SESSION_OUTBOUND_DEFAULTS = compileDefaultsTable(SESSION_OUTBOUND_DEFAULTS);

const COMPILED_SESSION_INBOUND_DEFAULTS = compileDefaultsTable(SESSION_INBOUND_DEFAULTS);

export function applyDefaultsNode(value: unknown, node: DefaultsNode): unknown {
  return applyCompiledNode(value, compileNode(node));
}

export function applyAgentSnapshotDefaults(
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  return COMPILED_AGENT_SNAPSHOT_DEFAULTS
    ? (applyCompiledNode(snapshot, COMPILED_AGENT_SNAPSHOT_DEFAULTS) as Record<string, unknown>)
    : snapshot;
}

export function applySessionOutboundDefaults(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const type = message.type;
  if (typeof type !== "string") return message;
  const node = COMPILED_SESSION_OUTBOUND_DEFAULTS.get(type);
  return node ? (applyCompiledNode(message, node) as Record<string, unknown>) : message;
}

export function applySessionInboundDefaults(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const type = message.type;
  if (typeof type !== "string") return message;
  const node = COMPILED_SESSION_INBOUND_DEFAULTS.get(type);
  return node ? (applyCompiledNode(message, node) as Record<string, unknown>) : message;
}
