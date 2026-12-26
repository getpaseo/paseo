import { setImmediate as nextTurn } from "node:timers/promises";
import { onTestFinished } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import type { AgentMetric, AgentTimelineItem } from "../agent-sdk-types.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../agent-timeline-store-types.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import type { ProviderSubagentDescriptor } from "../provider-subagents/store.js";
import type { AgentTimeline, TimelineWalkBackOptions } from "./internal/agent-timeline.js";
import type {
  AgentTimelineBackend,
  ChildUpdatePlan,
  DeliveryEvidence,
  DeliveryKeys,
  MaybePromise,
  PromptTimelineRow,
  RetiredChildSelector,
  TimelineBackendAppendResult,
  TimelineBackendCommitProviderSwitchResult,
  TimelineBackendRetireResult,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./internal/backend.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import { SqliteTimelineBackend, timelineSchema } from "./internal/sqlite-backend.js";

/**
 * Testing entry point of the timeline module. Production code imports `./index.js`.
 */

/** A backend tests can also ask for the rows rewinds retired, which stay stored. */
export interface InspectableTimelineBackend extends AgentTimelineBackend {
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[];
}

/**
 * The backends the timeline contract suite (`agent-timeline.test.ts`) runs against. Every
 * production backend is listed here.
 */
export const TIMELINE_CONTRACT_BACKENDS: ReadonlyArray<{
  name: string;
  create: () => InspectableTimelineBackend;
}> = [
  { name: "memory", create: () => new MemoryTimelineBackend() },
  { name: "sqlite", create: () => new SqliteTimelineBackend(openTestTimelineDatabase()) },
];

/**
 * Opens a fresh file-backed timeline database, closed when the calling test finishes, in a
 * directory removed when the process exits. Pass the path of an earlier database to reopen it, as
 * a daemon restart does.
 */
export function openTestTimelineDatabase(file?: string): DaemonDatabase {
  const database = openDaemonDatabase({
    path: file ?? nextTestDatabasePath(),
    modules: [timelineSchema],
    logger: createTestLogger(),
  });
  onTestFinished(() => database.close());
  return database;
}

/** Takes a history through a committed provider switch. */
export async function switchProvider(timeline: AgentTimeline, scope: TimelineScope): Promise<void> {
  const context = { includedItems: 1, truncated: false, charCount: 1, budgetChars: 100 };
  const intent = await timeline.beginProviderSwitch(scope, {
    messageId: "switching",
    fromProvider: "claude",
    fromPersistence: null,
    toProvider: "codex",
    toConfig: {},
    context,
  });
  await timeline.commitProviderSwitch(scope, intent.id, {
    markerEntry: {
      item: {
        type: "provider_switch",
        fromProvider: "claude",
        toProvider: "codex",
        fromSessionId: null,
        toSessionId: null,
        context,
      },
    },
  });
}

const TEST_READ_BATCH_SIZE = 200;

/**
 * Test-only helper: reads every active projected row from a sync timeline backend in order by
 * walking forward in bounded batches, without read-time item truncation.
 */
export function readAllBackendRows(
  backend: {
    rowsAfter(
      scope: TimelineScope,
      options: { afterSeq?: number; limit: number },
    ): ProjectedTimelineRow[];
  },
  scope: TimelineScope,
): ProjectedTimelineRow[] {
  const rows: ProjectedTimelineRow[] = [];
  let afterSeq: number | undefined;
  for (;;) {
    const batch = backend.rowsAfter(scope, { afterSeq, limit: TEST_READ_BATCH_SIZE });
    rows.push(...batch);
    if (batch.length < TEST_READ_BATCH_SIZE) return rows;
    afterSeq = batch[batch.length - 1]!.seqStart;
  }
}

/**
 * Test-only helper: reads every active projected row from an `AgentTimeline` in order by walking
 * backward in bounded batches.
 */
export async function readAllTimelineRows(
  timeline: Pick<AgentTimeline, "walkBack">,
  scope: TimelineScope,
): Promise<ProjectedTimelineRow[]> {
  const rows: ProjectedTimelineRow[] = [];
  for await (const row of timeline.walkBack(scope, { batchSize: TEST_READ_BATCH_SIZE })) {
    rows.push(row);
  }
  return rows.toReversed();
}

/**
 * Test-only helper: reads every active projected row through `AgentManager.walkTimelineBack`.
 */
export async function readAllAgentTimelineRows(
  manager: {
    walkTimelineBack(
      id: string,
      options?: TimelineWalkBackOptions,
    ): AsyncIterable<ProjectedTimelineRow>;
  },
  agentId: string,
): Promise<ProjectedTimelineRow[]> {
  const rows: ProjectedTimelineRow[] = [];
  for await (const row of manager.walkTimelineBack(agentId, { batchSize: TEST_READ_BATCH_SIZE })) {
    rows.push(row);
  }
  return rows.toReversed();
}

/**
 * Test-only helper: reads every active timeline item through `AgentManager.walkTimelineBack`.
 */
export async function readAllAgentTimelineItems(
  manager: {
    walkTimelineBack(
      id: string,
      options?: TimelineWalkBackOptions,
    ): AsyncIterable<ProjectedTimelineRow>;
  },
  agentId: string,
): Promise<AgentTimelineItem[]> {
  return (await readAllAgentTimelineRows(manager, agentId)).map((row) => row.item);
}

/**
 * Wraps a backend: defers every call by a turn of the event loop, the shape of an I/O-backed
 * store, records the committed appends and whole-history reads, and fails the next append,
 * retirement, or metrics stamp on request.
 */
export class DeferredTimelineBackend implements AgentTimelineBackend {
  readonly appends: TimelineEntry[][] = [];
  /** Reads that load every row: a fetch with `limit: 0`. */
  fullHistoryReads = 0;
  failNextAppend = false;
  failNextRetire = false;
  failNextStampTurnMetrics = false;

  constructor(private readonly inner: InspectableTimelineBackend = new MemoryTimelineBackend()) {}

  private async defer<T>(call: () => MaybePromise<T>): Promise<T> {
    await nextTurn();
    return await call();
  }

  create(scope: TimelineScope, seed: TimelineSeed): Promise<TimelineHead> {
    return this.defer(() => this.inner.create(scope, seed));
  }
  delete(scope: TimelineScope): Promise<void> {
    return this.defer(() => this.inner.delete(scope));
  }
  head(scope: TimelineScope): Promise<TimelineHead | null> {
    return this.defer(() => this.inner.head(scope));
  }
  append(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
  ): Promise<TimelineBackendAppendResult> {
    return this.defer(async () => {
      if (this.failNextAppend) {
        this.failNextAppend = false;
        throw new Error("disk full");
      }
      const result = await this.inner.append(scope, entries);
      this.appends.push([...entries]);
      return result;
    });
  }
  isRetired(scope: TimelineScope, entry: TimelineEntry): Promise<boolean> {
    return this.defer(() => this.inner.isRetired(scope, entry));
  }
  promptRows(scope: TimelineScope): Promise<PromptTimelineRow[]> {
    return this.defer(() => this.inner.promptRows(scope));
  }
  setRewind(scope: TimelineScope, rewind: TimelineRewindIntent | null): Promise<TimelineHead> {
    return this.defer(() => this.inner.setRewind(scope, rewind));
  }
  setProviderSwitch(
    scope: TimelineScope,
    providerSwitch: TimelineProviderSwitchIntent | null,
  ): Promise<TimelineHead> {
    return this.defer(() => this.inner.setProviderSwitch(scope, providerSwitch));
  }
  commitProviderSwitch(
    scope: TimelineScope,
    input: {
      markerEntry: TimelineEntry;
      nextIntent: TimelineProviderSwitchIntent | null;
    },
  ): Promise<TimelineBackendCommitProviderSwitchResult> {
    return this.defer(() => this.inner.commitProviderSwitch(scope, input));
  }
  children(agentId: string): Promise<TimelineChild[]> {
    return this.defer(() => this.inner.children(agentId));
  }
  child(scope: TimelineScope): Promise<TimelineChild | null> {
    return this.defer(() => this.inner.child(scope));
  }
  setChild(scope: TimelineScope, descriptor: ProviderSubagentDescriptor): Promise<void> {
    return this.defer(() => this.inner.setChild(scope, descriptor));
  }
  updateChildren<T>(
    agentId: string,
    update: (children: readonly TimelineChild[]) => ChildUpdatePlan<T>,
  ): Promise<T> {
    return this.defer(() => this.inner.updateChildren(agentId, update));
  }
  retire(
    scope: TimelineScope,
    input: { retireFromSeq: number; selectChildren: RetiredChildSelector },
  ): Promise<TimelineBackendRetireResult> {
    return this.defer(() => {
      if (this.failNextRetire) {
        this.failNextRetire = false;
        throw new Error("disk full");
      }
      return this.inner.retire(scope, input);
    });
  }
  /** Rows rewinds retired; they stay stored. */
  retiredRows(scope: TimelineScope): ProjectedTimelineRow[] {
    return this.inner.retiredRows(scope);
  }
  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): Promise<AgentTimelineRow | null> {
    return this.defer(() =>
      this.inner.attachProviderMessageId(scope, clientMessageId, providerMessageId, options),
    );
  }
  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): Promise<ProjectedTimelineRow | null> {
    return this.defer(() => {
      if (this.failNextStampTurnMetrics) {
        this.failNextStampTurnMetrics = false;
        throw new Error("disk full");
      }
      return this.inner.stampTurnMetrics(scope, metrics, options);
    });
  }
  findSubmittedPrompt(
    scope: TimelineScope,
    clientMessageId: string,
  ): Promise<AgentTimelineRow | null> {
    return this.defer(() => this.inner.findSubmittedPrompt(scope, clientMessageId));
  }
  findDeliveryEvidence(scope: TimelineScope, keys: DeliveryKeys): Promise<DeliveryEvidence> {
    return this.defer(() => this.inner.findDeliveryEvidence(scope, keys));
  }
  fetch(
    scope: TimelineScope,
    options: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    if (options.limit === 0) this.fullHistoryReads += 1;
    return this.defer(() => this.inner.fetch(scope, options));
  }
  rowsBefore(
    scope: TimelineScope,
    options: { beforeSeq?: number; limit: number },
  ): Promise<ProjectedTimelineRow[]> {
    return this.defer(() => this.inner.rowsBefore(scope, options));
  }
  rowsAfter(
    scope: TimelineScope,
    options: { afterSeq?: number; limit: number },
  ): Promise<ProjectedTimelineRow[]> {
    return this.defer(() => this.inner.rowsAfter(scope, options));
  }
  lastItem(scope: TimelineScope): Promise<AgentTimelineItem | null> {
    return this.defer(() => this.inner.lastItem(scope));
  }
  lastAssistantMessage(scope: TimelineScope, turnId?: string): Promise<string | null> {
    return this.defer(() => this.inner.lastAssistantMessage(scope, turnId));
  }
}
