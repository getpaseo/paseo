import { randomUUID } from "node:crypto";

import { ARIA_SNAPSHOT_SCRIPT_MARKER, buildAriaSnapshotScript } from "./aria-snapshot-script.js";
import { CdpSessionQueue } from "./cdp-session-queue.js";
import {
  framePath,
  inputRootLevel,
  isFrameGone,
  type ChildFrame,
  type FramePath,
  type ScriptFrame,
} from "./frames.js";

export interface SnapshotPage extends ScriptFrame {
  getURL(): string;
  getChildFrames(): ChildFrame[];
  // Records which <iframe> owns each child frame in its parent document (see FRAME_OWNERS_KEY).
  // Without it, the snapshot leaves child frames out.
  bindFrameOwners?(): Promise<void>;
}

export interface BrowserAriaSnapshot {
  format: "aria-yaml";
  snapshot: string;
  truncated: boolean;
  stats: BrowserAriaSnapshotStats;
}

export interface BrowserAriaSnapshotStats {
  nodeCount: number;
  refCount: number;
  textLength: number;
  iframeCount?: number;
  maxDepth?: number;
}

interface SnapshotNode {
  kind: "role" | "text" | "group";
  role?: string;
  name?: string;
  text?: string;
  attributes?: string[];
  ref?: string;
  // On an <iframe> node: the id of the child frame it hosts.
  frameId?: number;
  children?: SnapshotNode[];
}

interface RawAriaSnapshot {
  marker: string;
  root: SnapshotNode;
  refs: string[];
  truncated: boolean;
  stats: BrowserAriaSnapshotStats;
}

// The element and its fingerprint stay in the owning frame's ref table; this is how to reach it.
interface BrowserRefMetadata {
  ref: string;
  // The child frame that owns the element, or null for the main frame.
  frameId: number | null;
  snapshotId: string;
}

interface BrowserRefState {
  refs: Map<string, BrowserRefMetadata>;
}

// Where a ref's element lives: the frame that owns it first, then each ancestor frame up to and
// including the tab's main frame.
export interface BrowserRefTarget {
  frames: FramePath;
  // The child frames on the path, innermost first, so chain[level] is frames[level].
  chain: ChildFrame[];
  // The level in `frames` that takes pointer input for the element, and that frame's id, or
  // null when it is the main frame. See inputRootLevel.
  inputRootLevel: number;
  inputRootId: number | null;
  elementExpression: string;
}

export type BrowserRefActionResult =
  | { ok: true }
  | { ok: false; reason: "stale_ref" | "missing_ref" };
type BrowserRefFailure = Extract<BrowserRefActionResult, { ok: false }>;

type BrowserRefResolveResult = { ok: true; metadata: BrowserRefMetadata } | BrowserRefFailure;
export type BrowserRefTargetResult = { ok: true; target: BrowserRefTarget } | BrowserRefFailure;

interface FrameNode {
  node: SnapshotNode;
  depth: number;
}

interface SnapshotComposition {
  refs: BrowserRefMetadata[];
  stats: BrowserAriaSnapshotStats;
  truncated: boolean;
}

const TRUNCATION_MARKER = '- text: "Snapshot truncated."';
const MAX_RENDERED_TEXT_LENGTH = 80_000;
const MAX_SNAPSHOT_NODES = 1_500;
const MAX_SNAPSHOT_REFS = 500;
const MAX_SNAPSHOT_TEXT_LENGTH = 80_000;
const MAX_SNAPSHOT_ATTEMPTS = 3;
const MAIN_SNAPSHOT_ID_EXPRESSION =
  "(window.__PASEO_BROWSER_AUTOMATION__ || {}).snapshotId || null";

// The tab navigated during every attempt at a snapshot.
export class SnapshotNavigatedError extends Error {
  public constructor() {
    super("The page navigated while the snapshot was taken");
    this.name = "SnapshotNavigatedError";
  }
}

export class BrowserSnapshotEngine {
  private readonly statesByBrowserId = new Map<string, BrowserRefState>();
  private readonly snapshotQueues = new Map<string, CdpSessionQueue>();
  // Bumped by clearBrowser, when the tab navigates or closes.
  private readonly epochs = new Map<string, number>();

  // One snapshot at a time per browser: each rewrites the ref tables in every frame it walks, so
  // two that overlap would leave the first holding refs the second has replaced. The queue
  // outlives clearBrowser. A walk the tab navigated during, through a command (clearBrowser) or on
  // its own, is taken again instead of publishing refs for a document that is gone; a tab that
  // keeps navigating fails with SnapshotNavigatedError. `reservedTextLength` is text the caller returns
  // beside the snapshot, which comes out of the same rendered-text cap. `onWalked` runs after each
  // walk and before the check that the walked document is still there, so whatever it reads about
  // the page (its URL, its title) belongs to that document when the snapshot is returned.
  async snapshot(input: {
    browserId: string;
    page: SnapshotPage;
    reservedTextLength?: number;
    onWalked?: () => void;
  }): Promise<BrowserAriaSnapshot> {
    let queue = this.snapshotQueues.get(input.browserId);
    if (!queue) {
      queue = new CdpSessionQueue();
      this.snapshotQueues.set(input.browserId, queue);
    }
    return queue.run(async () => {
      for (let attempt = 1; attempt <= MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
        const epoch = this.epochOf(input.browserId);
        const taken = await this.takeSnapshot(input);
        if (taken.current && epoch === this.epochOf(input.browserId)) {
          this.statesByBrowserId.set(input.browserId, taken.state);
          return taken.snapshot;
        }
      }
      throw new SnapshotNavigatedError();
    });
  }

  private async takeSnapshot(input: {
    page: SnapshotPage;
    reservedTextLength?: number;
    onWalked?: () => void;
  }): Promise<{ snapshot: BrowserAriaSnapshot; state: BrowserRefState; current: boolean }> {
    const snapshotId = randomUUID();
    // Owners are bound before any document is walked, so each <iframe> node names its frame by
    // the browser's frame tree. An <iframe> added after this has no frame in the snapshot.
    if (input.page.getChildFrames().length > 0) {
      await input.page.bindFrameOwners?.().catch(() => undefined);
    }
    const main = parseAriaSnapshot(
      await input.page.executeJavaScript(
        buildAriaSnapshotScript({
          maxNodes: MAX_SNAPSHOT_NODES,
          maxRefs: MAX_SNAPSHOT_REFS,
          maxTextLength: MAX_SNAPSHOT_TEXT_LENGTH,
          refStart: 0,
          snapshotId,
        }),
      ),
    );
    const composition: SnapshotComposition = {
      refs: main.refs.map((ref) => ({ ref, frameId: null, snapshotId })),
      stats: { ...main.stats },
      truncated: main.truncated,
    };
    if (collectFrameNodes(main.root).length > 0) {
      await attachChildFrames({
        frames: input.page.getChildFrames(),
        parentId: null,
        root: main.root,
        depth: 0,
        composition,
        snapshotId,
      });
    }
    input.onWalked?.();
    // The main document can navigate during the walk, which would pair the tab's new URL with the
    // old document's controls. Its ref runtime carries this walk's id only if it is the document
    // that was walked.
    const current =
      (await input.page.executeJavaScript(MAIN_SNAPSHOT_ID_EXPRESSION).catch(() => null)) ===
      snapshotId;
    const rendered = renderSnapshot(main.root);
    const capped = capRenderedSnapshot(
      rendered,
      composition.truncated,
      MAX_RENDERED_TEXT_LENGTH - (input.reservedTextLength ?? 0),
    );
    return {
      current,
      state: { refs: new Map(composition.refs.map((ref) => [ref.ref, ref])) },
      snapshot: {
        format: "aria-yaml",
        snapshot: capped.snapshot,
        truncated: capped.truncated,
        stats: {
          ...composition.stats,
          refCount: composition.refs.length,
          textLength: capped.snapshot.length,
        },
      },
    };
  }

  private epochOf(browserId: string): number {
    return this.epochs.get(browserId) ?? 0;
  }

  async fill(input: {
    browserId: string;
    page: SnapshotPage;
    ref: string;
    value: string;
  }): Promise<BrowserRefActionResult> {
    return this.runRefScript(input, (ref) => buildFillScript(ref, input.value));
  }

  async select(input: {
    browserId: string;
    page: SnapshotPage;
    ref: string;
    value: string;
  }): Promise<BrowserRefActionResult> {
    return this.runRefScript(input, (ref) => buildSelectScript(ref, input.value));
  }

  clearBrowser(browserId: string): void {
    this.statesByBrowserId.delete(browserId);
    this.epochs.set(browserId, this.epochOf(browserId) + 1);
  }

  resolveRefTarget(input: {
    browserId: string;
    page: SnapshotPage;
    ref: string;
  }): BrowserRefTargetResult {
    const resolved = this.resolveRef(input);
    if (!resolved.ok) {
      return resolved;
    }
    const chain = frameChain(input.page, resolved.metadata.frameId);
    if (!chain) {
      return { ok: false, reason: "stale_ref" };
    }
    const level = inputRootLevel(chain);
    return {
      ok: true,
      target: {
        frames: framePath(chain, input.page),
        chain,
        inputRootLevel: level,
        inputRootId: chain[level]?.id ?? null,
        elementExpression: buildRuntimeElementExpression(resolved.metadata),
      },
    };
  }

  private async runRefScript(
    input: { browserId: string; page: SnapshotPage; ref: string },
    buildScript: (ref: BrowserRefMetadata) => string,
  ): Promise<BrowserRefActionResult> {
    const resolved = this.resolveRef(input);
    if (!resolved.ok) {
      return resolved;
    }
    const chain = frameChain(input.page, resolved.metadata.frameId);
    if (!chain) {
      return { ok: false, reason: "stale_ref" };
    }
    const owner = chain[0] ?? input.page;
    try {
      return readActionResult(await owner.executeJavaScript(buildScript(resolved.metadata)), true);
    } catch (error) {
      if (isFrameGone(error)) {
        return { ok: false, reason: "stale_ref" };
      }
      throw error;
    }
  }

  private resolveRef(input: { browserId: string; ref: string }): BrowserRefResolveResult {
    const state = this.statesByBrowserId.get(input.browserId);
    if (!state) {
      return { ok: false, reason: "stale_ref" };
    }
    const metadata = state.refs.get(input.ref);
    if (!metadata) {
      return { ok: false, reason: "missing_ref" };
    }
    return { ok: true, metadata };
  }
}

// The child frames from the owner up to the main frame's child, innermost first; empty for the
// main frame. Null when the owner, or any frame between it and the main frame, is gone.
function frameChain(page: SnapshotPage, frameId: number | null): ChildFrame[] | null {
  if (frameId === null) {
    return [];
  }
  const childFrames = page.getChildFrames();
  const chain: ChildFrame[] = [];
  let currentId: number | null = frameId;
  while (currentId !== null) {
    const id: number = currentId;
    const frame = childFrames.find((candidate) => candidate.id === id);
    if (!frame || chain.includes(frame)) {
      return null;
    }
    chain.push(frame);
    currentId = frame.parentId;
  }
  return chain;
}

// Snapshots each child frame into the <iframe> node that hosts it, in document order, out of the
// budget the frames before it left. A frame that is hidden, detached, or navigating mid-snapshot
// is left out; the rest of the snapshot stands.
async function attachChildFrames(input: {
  frames: ChildFrame[];
  parentId: number | null;
  root: SnapshotNode;
  depth: number;
  composition: SnapshotComposition;
  snapshotId: string;
}): Promise<void> {
  const { composition, snapshotId } = input;
  const frameNodes = collectFrameNodes(input.root);
  if (frameNodes.length === 0) {
    return;
  }
  for (const frameNode of frameNodes) {
    const child = input.frames.find(
      (frame) => frame.parentId === input.parentId && frame.id === frameNode.node.frameId,
    );
    if (!child) {
      continue;
    }
    const remainingNodes = MAX_SNAPSHOT_NODES - composition.stats.nodeCount;
    const remainingText = MAX_SNAPSHOT_TEXT_LENGTH - composition.stats.textLength;
    if (remainingNodes <= 0 || remainingText <= 0) {
      composition.truncated = true;
      return;
    }
    const snapshot = await child
      .executeJavaScript(
        buildAriaSnapshotScript({
          maxNodes: remainingNodes,
          maxRefs: Math.max(0, MAX_SNAPSHOT_REFS - composition.refs.length),
          maxTextLength: remainingText,
          refStart: composition.refs.length,
          snapshotId,
        }),
      )
      .then(parseAriaSnapshot)
      .catch(() => null);
    if (!snapshot) {
      continue;
    }
    const frameDepth = input.depth + frameNode.depth;
    frameNode.node.children = [
      ...(frameNode.node.children ?? []),
      ...(snapshot.root.children ?? []),
    ];
    composition.refs.push(...snapshot.refs.map((ref) => ({ ref, frameId: child.id, snapshotId })));
    composition.truncated ||= snapshot.truncated;
    composition.stats = {
      ...composition.stats,
      nodeCount: composition.stats.nodeCount + snapshot.stats.nodeCount,
      textLength: composition.stats.textLength + snapshot.stats.textLength,
      iframeCount: (composition.stats.iframeCount ?? 0) + (snapshot.stats.iframeCount ?? 0),
      maxDepth: Math.max(
        composition.stats.maxDepth ?? 0,
        frameDepth + (snapshot.stats.maxDepth ?? 0),
      ),
    };
    await attachChildFrames({
      frames: input.frames,
      parentId: child.id,
      root: frameNode.node,
      depth: frameDepth,
      composition,
      snapshotId,
    });
  }
}

function collectFrameNodes(root: SnapshotNode): FrameNode[] {
  const found: FrameNode[] = [];
  function visit(node: SnapshotNode, depth: number): void {
    if (node.frameId !== undefined) {
      found.push({ node, depth });
      return;
    }
    const childDepth = node.kind === "group" ? depth : depth + 1;
    for (const child of node.children ?? []) {
      visit(child, childDepth);
    }
  }
  for (const child of root.children ?? []) {
    visit(child, 1);
  }
  return found;
}

function readActionResult(value: unknown, staleWhenFalse: boolean): BrowserRefActionResult {
  if (value === false && staleWhenFalse) {
    return { ok: false, reason: "stale_ref" };
  }
  if (isActionFailure(value)) {
    return { ok: false, reason: value.reason };
  }
  return { ok: true };
}

function isActionFailure(value: unknown): value is BrowserRefFailure {
  if (!value || typeof value !== "object") {
    return false;
  }
  const reason = (value as Record<string, unknown>).reason;
  return reason === "stale_ref" || reason === "missing_ref";
}

function parseAriaSnapshot(value: unknown): RawAriaSnapshot {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object") {
    return emptySnapshot();
  }
  const record = parsed as Record<string, unknown>;
  if (record.marker !== ARIA_SNAPSHOT_SCRIPT_MARKER) {
    return emptySnapshot();
  }
  const root = parseSnapshotNode(record.root);
  return {
    marker: ARIA_SNAPSHOT_SCRIPT_MARKER,
    root: root ?? emptySnapshot().root,
    refs: parseRefs(record.refs),
    truncated: record.truncated === true,
    stats: parseStats(record.stats),
  };
}

function emptySnapshot(): RawAriaSnapshot {
  return {
    marker: ARIA_SNAPSHOT_SCRIPT_MARKER,
    root: { kind: "role", role: "document", name: "", children: [] },
    refs: [],
    truncated: false,
    stats: { nodeCount: 0, refCount: 0, textLength: 0, iframeCount: 0, maxDepth: 0 },
  };
}

function parseSnapshotNode(value: unknown): SnapshotNode | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "role" && kind !== "text" && kind !== "group") {
    return null;
  }
  return {
    kind,
    ...(readString(record.role) ? { role: readString(record.role) ?? undefined } : {}),
    ...(readString(record.name) ? { name: readString(record.name) ?? undefined } : {}),
    ...(readString(record.text) ? { text: readString(record.text) ?? undefined } : {}),
    ...(readString(record.ref) ? { ref: readString(record.ref) ?? undefined } : {}),
    ...parseFrameId(record.frameId),
    attributes: readStringArray(record.attributes),
    children: Array.isArray(record.children)
      ? record.children.flatMap((child): SnapshotNode[] => {
          const parsed = parseSnapshotNode(child);
          return parsed ? [parsed] : [];
        })
      : [],
  };
}

function parseFrameId(value: unknown): Pick<SnapshotNode, "frameId"> {
  const frameId = readNumber(value);
  return frameId === null ? {} : { frameId };
}

function parseRefs(value: unknown): string[] {
  return readStringArray(value).filter((ref) => /^@e\d+$/.test(ref));
}

function parseStats(value: unknown): BrowserAriaSnapshotStats {
  if (!value || typeof value !== "object") {
    return { nodeCount: 0, refCount: 0, textLength: 0 };
  }
  const record = value as Record<string, unknown>;
  return {
    nodeCount: readNumber(record.nodeCount) ?? 0,
    refCount: readNumber(record.refCount) ?? 0,
    textLength: readNumber(record.textLength) ?? 0,
    ...(readNumber(record.iframeCount) !== null
      ? { iframeCount: readNumber(record.iframeCount) ?? undefined }
      : {}),
    ...(readNumber(record.maxDepth) !== null
      ? { maxDepth: readNumber(record.maxDepth) ?? undefined }
      : {}),
  };
}

function renderSnapshot(root: SnapshotNode): string {
  const lines = renderNode(root, 0);
  return lines.length > 0 ? lines.join("\n") : "- document";
}

function renderNode(node: SnapshotNode, depth: number): string[] {
  if (node.kind === "group") {
    return (node.children ?? []).flatMap((child) => renderNode(child, depth));
  }
  const indent = "  ".repeat(depth);
  if (node.kind === "text") {
    return [`${indent}- text: ${JSON.stringify(node.text ?? "")}`];
  }
  const attrs = [...(node.attributes ?? [])];
  if (node.ref) {
    attrs.push(`ref=${node.ref}`);
  }
  const suffix = attrs.length > 0 ? ` [${attrs.join(" ")}]` : "";
  const ownLine = `${indent}- ${node.role ?? "generic"}${node.name ? ` ${JSON.stringify(node.name)}` : ""}${suffix}`;
  const childLines = (node.children ?? []).flatMap((child) => renderNode(child, depth + 1));
  return [ownLine, ...childLines];
}

function capRenderedSnapshot(
  snapshot: string,
  alreadyTruncated: boolean,
  maxLength: number,
): { snapshot: string; truncated: boolean } {
  if (snapshot.length <= maxLength && !alreadyTruncated) {
    return { snapshot, truncated: false };
  }
  if (snapshot.length + 1 + TRUNCATION_MARKER.length <= maxLength) {
    return { snapshot: `${snapshot}\n${TRUNCATION_MARKER}`, truncated: true };
  }
  const availableLength = maxLength - TRUNCATION_MARKER.length - 1;
  const capped = snapshot.slice(0, Math.max(0, availableLength)).replace(/\n[^\n]*$/, "");
  return { snapshot: `${capped}\n${TRUNCATION_MARKER}`, truncated: true };
}

function buildFillScript(metadata: BrowserRefMetadata, value: string): string {
  return String.raw`(() => {
    const resolved = ${buildResolveExpression(metadata)};
    if (!resolved.ok) return resolved;
    const element = resolved.element;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    element.focus();
    const nextValue = ${JSON.stringify(value)};
    if ('value' in element) {
      const view = element.ownerDocument.defaultView;
      let prototype = null;
      if (element.tagName === 'INPUT') {
        prototype = view.HTMLInputElement.prototype;
      } else if (element.tagName === 'TEXTAREA') {
        prototype = view.HTMLTextAreaElement.prototype;
      }
      // Bypass instance setters so framework value trackers observe the input event as a change.
      if (prototype) Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, nextValue);
      else element.value = nextValue;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    element.textContent = nextValue;
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextValue }));
    return { ok: true };
  })()`;
}

function buildSelectScript(metadata: BrowserRefMetadata, value: string): string {
  return String.raw`(() => {
    const resolved = ${buildResolveExpression(metadata)};
    if (!resolved.ok) return resolved;
    const element = resolved.element;
    element.scrollIntoView?.({ block: 'center', inline: 'center' });
    element.focus?.();
    const nextValue = ${JSON.stringify(value)};
    if ('value' in element) {
      element.value = nextValue;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    }
    return false;
  })()`;
}

function buildRuntimeElementExpression(metadata: BrowserRefMetadata): string {
  return String.raw`(() => {
    const resolved = ${buildResolveExpression(metadata)};
    if (!resolved.ok) return null;
    return resolved.element;
  })()`;
}

function buildResolveExpression(metadata: BrowserRefMetadata): string {
  return `window.__PASEO_BROWSER_AUTOMATION__?.resolve(${JSON.stringify(metadata.ref)}, ${JSON.stringify(metadata.snapshotId)}) ?? { ok: false, reason: 'stale_ref' }`;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
