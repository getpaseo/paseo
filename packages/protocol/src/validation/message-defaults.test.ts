import { describe, expect, it } from "vitest";
import {
  AGENT_SNAPSHOT_DEFAULTS,
  SESSION_INBOUND_DEFAULTS,
  SESSION_OUTBOUND_DEFAULTS,
} from "../generated/validation/message-defaults.js";
import {
  applyAgentSnapshotDefaults,
  applyDefaultsNode,
  applySessionInboundDefaults,
  applySessionOutboundDefaults,
  type DefaultsLiteral,
  type DefaultsNode,
} from "./message-defaults.js";

// ---------------------------------------------------------------------------
// Reference baseline interpreter for equivalence verification
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function baselineCloneDefaultValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => baselineCloneDefaultValue(item));
  }
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = baselineCloneDefaultValue(entry);
    }
    return copy;
  }
  return value;
}

function baselineMatchesLiterals(
  record: Record<string, unknown>,
  expected: Readonly<Record<string, DefaultsLiteral>>,
): boolean {
  for (const [key, literal] of Object.entries(expected)) {
    if (record[key] !== literal) {
      return false;
    }
  }
  return true;
}

function baselineApplyObjectDefaults(
  value: Record<string, unknown>,
  props: Readonly<Record<string, DefaultsNode>>,
): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const [key, child] of Object.entries(props)) {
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
      if (child.k === "d") {
        if (!next) next = { ...value };
        next[key] = baselineCloneDefaultValue(child.v);
      } else if (child.k === "p") {
        if (!next) next = { ...value };
        const seeded = baselineCloneDefaultValue(child.v);
        next[key] = child.i ? baselineApplyNode(seeded, child.i) : seeded;
      }
      continue;
    }
    const updated = baselineApplyNode(current, child);
    if (updated !== current) {
      if (!next) next = { ...value };
      next[key] = updated;
    }
  }
  return next ?? value;
}

function baselineApplyArrayDefaults(value: unknown[], element: DefaultsNode): unknown[] {
  let next: unknown[] | null = null;
  for (let i = 0; i < value.length; i++) {
    const current = value[i];
    const updated = baselineApplyNode(current, element);
    if (updated !== current) {
      if (!next) next = value.slice();
      next[i] = updated;
    }
  }
  return next ?? value;
}

function baselineApplyRecordDefaults(
  value: Record<string, unknown>,
  element: DefaultsNode,
): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const [key, current] of Object.entries(value)) {
    const updated = baselineApplyNode(current, element);
    if (updated !== current) {
      if (!next) next = { ...value };
      next[key] = updated;
    }
  }
  return next ?? value;
}

function baselineApplyNode(value: unknown, node: DefaultsNode): unknown {
  if (node.k === "d") {
    if (value === undefined) return baselineCloneDefaultValue(node.v);
    return node.i ? baselineApplyNode(value, node.i) : value;
  }
  if (node.k === "p") {
    if (value === undefined) {
      const seeded = baselineCloneDefaultValue(node.v);
      return node.i ? baselineApplyNode(seeded, node.i) : seeded;
    }
    return node.i ? baselineApplyNode(value, node.i) : value;
  }
  if (node.k === "o") {
    return isRecord(value) ? baselineApplyObjectDefaults(value, node.p) : value;
  }
  if (node.k === "a") {
    return Array.isArray(value) ? baselineApplyArrayDefaults(value, node.e) : value;
  }
  if (node.k === "r") {
    return isRecord(value) ? baselineApplyRecordDefaults(value, node.e) : value;
  }
  if (node.k === "s") {
    let current = value;
    for (const step of node.s) {
      current = baselineApplyNode(current, step);
    }
    return current;
  }
  if (node.k === "m" && isRecord(value)) {
    for (const branch of node.b) {
      if (baselineMatchesLiterals(value, branch.m)) {
        return baselineApplyNode(value, branch.n);
      }
    }
  }
  return value;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("message-defaults", () => {
  it("applies default ('d') and prefault ('p') nodes with fresh mutable clones", () => {
    const node: DefaultsNode = {
      k: "o",
      p: {
        label: { k: "d", v: "untitled" },
        tags: { k: "d", v: ["a"] },
        meta: { k: "d", v: { nested: { count: 0 } } },
        prefaultObj: {
          k: "p",
          v: {},
          i: { k: "o", p: { enabled: { k: "d", v: true }, list: { k: "d", v: [] } } },
        },
      },
    };

    const first = applyDefaultsNode({}, node) as Record<string, unknown>;
    const second = applyDefaultsNode({}, node) as Record<string, unknown>;

    expect(first).toEqual({
      label: "untitled",
      tags: ["a"],
      meta: { nested: { count: 0 } },
      prefaultObj: { enabled: true, list: [] },
    });
    expect(first).toEqual(second);

    // Mutating cloned defaults on first result must not leak to second result
    (first.tags as string[]).push("mutated");
    ((first.meta as Record<string, unknown>).nested as Record<string, unknown>).count = 99;
    expect(second.tags).toEqual(["a"]);
    expect(second.meta).toEqual({ nested: { count: 0 } });
  });

  it("applies fallback ('f') nodes for undefined/null and preserves existing non-null values", () => {
    const node: DefaultsNode = {
      k: "o",
      p: {
        worktreeRoot: { k: "f", from: "cwd" },
      },
    };

    expect(applyDefaultsNode({ cwd: "/repo" }, node)).toEqual({
      cwd: "/repo",
      worktreeRoot: "/repo",
    });
    expect(applyDefaultsNode({ cwd: "/repo", worktreeRoot: null }, node)).toEqual({
      cwd: "/repo",
      worktreeRoot: "/repo",
    });

    const alreadySet = { cwd: "/repo", worktreeRoot: "/custom" };
    expect(applyDefaultsNode(alreadySet, node)).toBe(alreadySet);

    const missingSource = { other: 1 };
    expect(applyDefaultsNode(missingSource, node)).toBe(missingSource);
  });

  it("applies array ('a') and record ('r') defaults with copy-on-write identity", () => {
    const arrayNode: DefaultsNode = {
      k: "a",
      e: { k: "o", p: { log: { k: "d", v: "" } } },
    };

    const completeArr = [{ log: "ok" }, { log: "done" }];
    expect(applyDefaultsNode(completeArr, arrayNode)).toBe(completeArr);

    const partialArr = [{ log: "ok" }, {}];
    const updatedArr = applyDefaultsNode(partialArr, arrayNode) as Record<string, unknown>[];
    expect(updatedArr).not.toBe(partialArr);
    expect(updatedArr[0]).toBe(partialArr[0]);
    expect(updatedArr[1]).toEqual({ log: "" });

    const recordNode: DefaultsNode = {
      k: "r",
      e: { k: "o", p: { enabled: { k: "d", v: false } } },
    };

    const proto = { inherited: {} };
    const completeRec = Object.assign(Object.create(proto) as Record<string, unknown>, {
      a: { enabled: true },
      b: { enabled: false },
    });
    expect(applyDefaultsNode(completeRec, recordNode)).toBe(completeRec);

    const partialRec = Object.assign(Object.create(proto) as Record<string, unknown>, {
      a: { enabled: true },
      b: {},
    });
    const updatedRec = applyDefaultsNode(partialRec, recordNode) as Record<string, unknown>;
    expect(updatedRec).not.toBe(partialRec);
    expect(updatedRec.a).toBe(partialRec.a);
    expect(updatedRec.b).toEqual({ enabled: false });
    expect(Object.hasOwn(updatedRec, "inherited")).toBe(false);
  });

  it("applies all match ('m') node shapes: empty, m1, md, mm, ml, duplicate, and NaN", () => {
    // 0 branches
    const emptyMatch: DefaultsNode = { k: "m", b: [] };
    const sample = { type: "x" };
    expect(applyDefaultsNode(sample, emptyMatch)).toBe(sample);

    // 1 branch, 1 key (m1)
    const m1Node: DefaultsNode = {
      k: "m",
      b: [{ m: { type: "worktree_setup" }, n: { k: "o", p: { log: { k: "d", v: "" } } } }],
    };
    const m1NoMatch = { type: "other" };
    expect(applyDefaultsNode(m1NoMatch, m1Node)).toBe(m1NoMatch);
    expect(applyDefaultsNode({ type: "worktree_setup" }, m1Node)).toEqual({
      type: "worktree_setup",
      log: "",
    });

    // Multi-branch single discriminator key (md) + duplicate branch first-match-wins
    const mdNode: DefaultsNode = {
      k: "m",
      b: [
        { m: { kind: "a" }, n: { k: "o", p: { v: { k: "d", v: 1 } } } },
        { m: { kind: "a" }, n: { k: "o", p: { v: { k: "d", v: 999 } } } },
        { m: { kind: "b" }, n: { k: "o", p: { v: { k: "d", v: 2 } } } },
      ],
    };
    expect(applyDefaultsNode({ kind: "a" }, mdNode)).toEqual({ kind: "a", v: 1 });
    expect(applyDefaultsNode({ kind: "b" }, mdNode)).toEqual({ kind: "b", v: 2 });
    const mdComplete = { kind: "b", v: 42 };
    expect(applyDefaultsNode(mdComplete, mdNode)).toBe(mdComplete);

    // Multi-branch multi-key with common discriminator (mm)
    const mmNode: DefaultsNode = {
      k: "m",
      b: [
        { m: { type: "tool_call", status: "running" }, n: { k: "o", p: { x: { k: "d", v: 1 } } } },
        {
          m: { type: "tool_call", status: "completed" },
          n: { k: "o", p: { x: { k: "d", v: 2 } } },
        },
        { m: { type: "tool_call", status: "failed" }, n: { k: "o", p: { x: { k: "d", v: 3 } } } },
      ],
    };
    expect(applyDefaultsNode({ type: "tool_call", status: "completed" }, mmNode)).toEqual({
      type: "tool_call",
      status: "completed",
      x: 2,
    });
    const mmWrongType = { type: "message", status: "completed" };
    expect(applyDefaultsNode(mmWrongType, mmNode)).toBe(mmWrongType);

    // Multi-branch disjoint keys (ml fallback)
    const mlNode: DefaultsNode = {
      k: "m",
      b: [
        { m: { alpha: true }, n: { k: "o", p: { hit: { k: "d", v: "alpha" } } } },
        { m: { beta: 7 }, n: { k: "o", p: { hit: { k: "d", v: "beta" } } } },
      ],
    };
    expect(applyDefaultsNode({ alpha: true, beta: 7 }, mlNode)).toEqual({
      alpha: true,
      beta: 7,
      hit: "alpha",
    });
    expect(applyDefaultsNode({ beta: 7 }, mlNode)).toEqual({ beta: 7, hit: "beta" });

    // NaN literal must never match (=== semantics, not SameValueZero)
    const nanNode: DefaultsNode = {
      k: "m",
      b: [
        { m: { n: Number.NaN }, n: { k: "o", p: { hit: { k: "d", v: "nan" } } } },
        { m: { n: 1 }, n: { k: "o", p: { hit: { k: "d", v: "one" } } } },
      ],
    };
    const nanInput = { n: Number.NaN };
    expect(applyDefaultsNode(nanInput, nanNode)).toBe(nanInput);
    expect(applyDefaultsNode({ n: 1 }, nanNode)).toEqual({ n: 1, hit: "one" });
  });

  it("applies sequence ('s') nodes in order and preserves reference identity on no-op", () => {
    const seqNode: DefaultsNode = {
      k: "s",
      s: [
        { k: "o", p: { a: { k: "d", v: 1 } } },
        { k: "o", p: { b: { k: "f", from: "a" } } },
      ],
    };

    expect(applyDefaultsNode({}, seqNode)).toEqual({ a: 1, b: 1 });
    const complete = { a: 10, b: 20 };
    expect(applyDefaultsNode(complete, seqNode)).toBe(complete);
  });

  it("preserves exact === reference identity on no-op protocol messages and ignores prototype keys", () => {
    const completeAgent = {
      id: "agent-1",
      capabilities: {
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      pendingPermissions: [{ detail: { type: "bash" } }],
      labels: { env: "prod" },
    };
    expect(applyAgentSnapshotDefaults(completeAgent)).toBe(completeAgent);

    const completeTimeline = {
      type: "fetch_agent_timeline_response",
      payload: {
        agent: completeAgent,
        entries: [
          { item: { type: "user_message", text: "hi" } },
          { item: { type: "tool_call", status: "completed", detail: { type: "bash" } } },
          {
            item: {
              type: "tool_call",
              status: "completed",
              detail: { type: "worktree_setup", commands: [{ log: "ready" }] },
            },
          },
        ],
      },
    };
    expect(applySessionOutboundDefaults(completeTimeline)).toBe(completeTimeline);

    const completeStream = {
      type: "agent_stream",
      payload: {
        event: {
          type: "timeline",
          item: { type: "tool_call", status: "running", detail: { type: "read" } },
        },
      },
    };
    expect(applySessionOutboundDefaults(completeStream)).toBe(completeStream);

    const completeRecordSub = {
      type: "agent.timeline.set_subscription.response",
      payload: { agents: { a1: completeAgent } },
    };
    expect(applySessionOutboundDefaults(completeRecordSub)).toBe(completeRecordSub);

    const completeInbound = {
      type: "capture_terminal_request",
      stripAnsi: false,
    };
    expect(applySessionInboundDefaults(completeInbound)).toBe(completeInbound);

    const protoType = { type: "toString" };
    expect(applySessionOutboundDefaults(protoType)).toBe(protoType);
    expect(applySessionInboundDefaults(protoType)).toBe(protoType);

    const nonStringType = { type: 123 };
    expect(applySessionOutboundDefaults(nonStringType)).toBe(nonStringType);
    expect(applySessionInboundDefaults(nonStringType)).toBe(nonStringType);
  });

  it("matches baseline identically (deepEqual + === identity) across randomized DefaultsNode graphs", () => {
    const rng = createRng(0x5eed1234);
    const literalPool: DefaultsLiteral[] = ["a", "b", "c", 0, 1, true, false];
    const keyPool = ["k0", "k1", "k2", "k3", "type", "status"];

    function genNode(depth: number): DefaultsNode {
      if (depth >= 3) {
        const pick = Math.floor(rng() * 3);
        if (pick === 0) return { k: "d", v: literalPool[Math.floor(rng() * literalPool.length)] };
        if (pick === 1) return { k: "d", v: rng() < 0.5 ? [] : { flag: false } };
        return { k: "f", from: keyPool[Math.floor(rng() * keyPool.length)]! };
      }

      const kind = Math.floor(rng() * 7);
      if (kind === 0) {
        const p: Record<string, DefaultsNode> = {};
        const count = 1 + Math.floor(rng() * 3);
        for (let i = 0; i < count; i++) {
          p[keyPool[Math.floor(rng() * keyPool.length)]!] = genNode(depth + 1);
        }
        return { k: "o", p };
      }
      if (kind === 1) {
        return { k: "a", e: genNode(depth + 1) };
      }
      if (kind === 2) {
        return { k: "r", e: genNode(depth + 1) };
      }
      if (kind === 3) {
        const branchCount = Math.floor(rng() * 4);
        const sharedKey = rng() < 0.7 ? "type" : null;
        const b: { m: Record<string, DefaultsLiteral>; n: DefaultsNode }[] = [];
        for (let i = 0; i < branchCount; i++) {
          const m: Record<string, DefaultsLiteral> = {};
          if (sharedKey) {
            m[sharedKey] = literalPool[Math.floor(rng() * 3)]!;
          }
          if (!sharedKey || rng() < 0.5) {
            m[keyPool[Math.floor(rng() * keyPool.length)]!] =
              literalPool[Math.floor(rng() * literalPool.length)]!;
          }
          b.push({ m, n: genNode(depth + 1) });
        }
        return { k: "m", b };
      }
      if (kind === 4) {
        return { k: "s", s: [genNode(depth + 1), genNode(depth + 1)] };
      }
      if (kind === 5) {
        return {
          k: "p",
          v: rng() < 0.5 ? {} : [],
          i: genNode(depth + 1),
        };
      }
      return {
        k: "d",
        v: rng() < 0.5 ? null : { x: 1 },
        i: rng() < 0.5 ? genNode(depth + 1) : undefined,
      };
    }

    function genValue(depth: number): unknown {
      const pick = rng();
      if (depth >= 3 || pick < 0.25) {
        if (pick < 0.08) return undefined;
        if (pick < 0.14) return null;
        return literalPool[Math.floor(rng() * literalPool.length)];
      }
      if (pick < 0.5) {
        const len = Math.floor(rng() * 4);
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) arr.push(genValue(depth + 1));
        return arr;
      }
      const obj: Record<string, unknown> = {};
      const count = Math.floor(rng() * 5);
      for (let i = 0; i < count; i++) {
        obj[keyPool[Math.floor(rng() * keyPool.length)]!] = genValue(depth + 1);
      }
      return obj;
    }

    for (let t = 0; t < 250; t++) {
      const node = genNode(0);
      for (let s = 0; s < 4; s++) {
        const input = genValue(0);
        const expected = baselineApplyNode(input, node);
        const actual = applyDefaultsNode(input, node);
        expect(actual).toEqual(expected);
        expect(actual === input).toBe(expected === input);
      }
    }
  });

  it("matches baseline across generated protocol default tables", () => {
    if (AGENT_SNAPSHOT_DEFAULTS) {
      const partialAgent = { id: "a-1", capabilities: {}, pendingPermissions: [{}] };
      const expected = baselineApplyNode(partialAgent, AGENT_SNAPSHOT_DEFAULTS);
      const actual = applyAgentSnapshotDefaults(partialAgent);
      expect(actual).toEqual(expected);
      expect(actual === partialAgent).toBe(expected === partialAgent);
    }

    for (const [type, node] of Object.entries(SESSION_OUTBOUND_DEFAULTS)) {
      const emptyMsg = { type, payload: {} };
      const expected = baselineApplyNode(emptyMsg, node);
      const actual = applySessionOutboundDefaults(emptyMsg);
      expect(actual).toEqual(expected);
      expect(actual === emptyMsg).toBe(expected === emptyMsg);
    }

    for (const [type, node] of Object.entries(SESSION_INBOUND_DEFAULTS)) {
      const emptyMsg = { type, payload: {} };
      const expected = baselineApplyNode(emptyMsg, node);
      const actual = applySessionInboundDefaults(emptyMsg);
      expect(actual).toEqual(expected);
      expect(actual === emptyMsg).toBe(expected === emptyMsg);
    }
  });
});
