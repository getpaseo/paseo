import type { CachedTimeline } from "@/runtime/replica-cache";
import { TIMELINE_FETCH_PAGE_SIZE } from "../timeline-fetch-policy";
import { type Device, type HeldChat, type PageRequest, SimulatedApp } from "./app";
import type { RecordedDaemon, RecordedEvent } from "./daemon";

/** What the simulated system is allowed to do beyond ordering events, answers and paints. */
export interface Conditions {
  /** The most rows one page carries. The app asks for 40; a smaller number makes a long absence. */
  pageLimit: number;
  /** A page reaches back to the start of its first turn. A host with a page budget can cut it. */
  keepsWholeTurns: boolean;
  /** Other chats share the subscribe request, so rows can pass between the check and its answer. */
  subscribesWithOtherChats: boolean;
  /** Rows stored after a page was read can reach the app before that page. */
  rowsOvertakePages: boolean;
  /**
   * A chat that was sent something between the comparison and the subscribe answer answers
   * "behind" (#14969). The client drops what it was sent, so older daemons lose it.
   */
  answersBehindOnceSent: boolean;
  /** Live rows say which stored row they change (`seqStart`). An older daemon leaves it out. */
  namesLiveRows: boolean;
}

/** A current daemon, one chat, and pages as large as the app asks for. */
export const BASE_CONDITIONS: Conditions = {
  pageLimit: TIMELINE_FETCH_PAGE_SIZE,
  keepsWholeTurns: true,
  subscribesWithOtherChats: false,
  rowsOvertakePages: false,
  answersBehindOnceSent: true,
  namesLiveRows: true,
};

export interface SavedCopy {
  timeline: CachedTimeline;
  how: string;
}

/** The app's state at the moment events start to go missing, after `eventCount` events. */
export type Start =
  | { kind: "reload"; eventCount: number; copy: SavedCopy }
  | { kind: "reconnect"; eventCount: number }
  | { kind: "first open"; eventCount: number; device: Device };

/** Live rows reach the chat through a short queue: one at a time, or as one batch. */
export type Batching = "one by one" | "batched";

export type Move =
  | "next event"
  | "subscribe check"
  | "subscribe answer"
  | "page read"
  | "page"
  | "paint";

export type Choose = (moves: Move[]) => Move;

export interface Outcome {
  /** What happened, one plain sentence each. */
  steps: string[];
  held: HeldChat;
  saved: CachedTimeline | null;
  /** A page took loaded rows off the screen although it brought none the app had not received. */
  droppedRowsForNothing: boolean;
  /** Rows passed between the daemon's check and its answer, and it still said "current". */
  calledCurrentPastNewRows: boolean;
}

type PageAnswer = Parameters<PageRequest["answer"]>[0];

export async function simulate(input: {
  daemon: RecordedDaemon;
  start: Start;
  conditions: Conditions;
  batching: Batching;
  choose: Choose;
}): Promise<Outcome> {
  const run = new Run(input.daemon, input.start, input.conditions, input.batching);
  try {
    await run.begin();
    for (let moves = run.moves(); moves.length > 0; moves = run.moves()) {
      await run.perform(input.choose(moves));
    }
    return run.outcome();
  } finally {
    run.close();
  }
}

/** What the app has saved after a fixed list of moves, as if it were closed at that moment. */
export async function savedAfter(
  daemon: RecordedDaemon,
  start: Start,
  moves: readonly Move[],
): Promise<CachedTimeline | null> {
  const run = new Run(daemon, start, BASE_CONDITIONS, "one by one");
  try {
    await run.begin();
    for (const move of moves) await run.perform(move);
    return run.saved();
  } finally {
    run.close();
  }
}

/**
 * Runs `run` once for every distinct sequence of answers its `choose` can give, depth first.
 */
export async function* everyOrder<Result>(
  run: (choose: Choose) => Promise<Result>,
): AsyncGenerator<Result> {
  const path: { picked: number; of: number }[] = [];
  do {
    let depth = 0;
    yield await run((moves) => {
      if (depth === path.length) path.push({ picked: 0, of: moves.length });
      const move = moves[path[depth].picked];
      depth += 1;
      return move;
    });
    while (path.length > 0 && path[path.length - 1].picked + 1 === path[path.length - 1].of) {
      path.pop();
    }
    if (path.length > 0) path[path.length - 1].picked += 1;
  } while (path.length > 0);
}

/** The app reacts to a message in promise callbacks, all of which run before the next task. */
function appReacts(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

class Run {
  private readonly app: SimulatedApp;
  private readonly steps: string[] = [];
  private readonly missed: RecordedEvent[] = [];
  private eventCount: number;
  private attached = false;
  /** The daemon compared positions after this many events and has not answered yet. */
  private checkedAfter: number | null = null;
  private pageInFlight: PageAnswer | null = null;
  private calledCurrentPastNewRows = false;

  constructor(
    private readonly daemon: RecordedDaemon,
    private readonly start: Start,
    private readonly conditions: Conditions,
    private readonly batching: Batching,
  ) {
    this.eventCount = start.kind === "reconnect" ? 0 : start.eventCount;
    this.app = new SimulatedApp({
      device: start.kind === "first open" ? start.device : "browser",
      saved: start.kind === "reload" ? start.copy.timeline : null,
      agent: start.kind === "reload" ? daemon.agentAfter(start.eventCount) : null,
    });
  }

  async begin(): Promise<void> {
    this.app.open();
    await appReacts();
    this.app.connect();
    await appReacts();
    if (this.start.kind === "reconnect") await this.followLiveThenDrop(this.start.eventCount);
    this.steps.push(this.describeStart());
  }

  /**
   * Everything that can happen next. Once no event is left, order no longer changes anything. A
   * scheduled paint comes first: all it does is let the app ask for its next page, and the answer
   * to that page can already come at any later moment.
   */
  moves(): Move[] {
    if (this.app.awaitsPaint) return ["paint"];
    const answers = this.answers();
    if (this.eventCount === this.daemon.events.length) return answers.slice(0, 1);
    return ["next event", ...answers];
  }

  async perform(move: Move): Promise<void> {
    switch (move) {
      case "next event":
        this.nextEvent();
        break;
      case "subscribe check":
        this.checkedAfter = this.eventCount;
        this.steps.push("The app reconnects; the daemon compares this chat, then other chats.");
        break;
      case "subscribe answer":
        this.answerSubscribe(this.checkedAfter ?? this.eventCount);
        break;
      case "page read":
        this.pageInFlight = this.readPage();
        this.steps.push(`The daemon reads a page: ${describePage(this.pageInFlight)}.`);
        break;
      case "page":
        this.deliverPage();
        break;
      case "paint":
        this.app.paint();
        this.steps.push("The screen shows the first page.");
        break;
    }
    await appReacts();
  }

  outcome(): Outcome {
    this.reportMissed();
    this.app.applyQueuedRows();
    return {
      steps: this.steps,
      held: this.app.held(),
      saved: this.app.saved(),
      droppedRowsForNothing: this.app.droppedRowsForNothing,
      calledCurrentPastNewRows: this.calledCurrentPastNewRows,
    };
  }

  saved(): CachedTimeline | null {
    return this.app.saved();
  }

  close(): void {
    this.app.close();
  }

  private answers(): Move[] {
    const answers: Move[] = [];
    const subscribe = this.app.subscribeRequest;
    if (subscribe) {
      const checksFirst = this.conditions.subscribesWithOtherChats && subscribe.position !== null;
      const checked = this.checkedAfter !== null;
      answers.push(checksFirst && !checked ? "subscribe check" : "subscribe answer");
    }
    if (this.pageInFlight) answers.push("page");
    else if (this.app.pageRequest) {
      answers.push(this.conditions.rowsOvertakePages ? "page read" : "page");
    }
    if (this.app.awaitsPaint) answers.push("paint");
    return answers;
  }

  private nextEvent(): void {
    const next = this.daemon.events[this.eventCount];
    this.eventCount += 1;
    if (!this.attached) {
      this.missed.push(next);
      return;
    }
    this.steps.push(`Live: ${describeEvent(next)}.`);
    this.deliver(next);
  }

  private deliver({ event, live }: RecordedEvent): void {
    this.app.receive(this.conditions.namesLiveRows ? live : { ...live, seqStart: undefined });
    if (event.kind !== "row") this.app.receiveAgent(this.daemon.agentAfter(this.eventCount));
    if (this.batching === "one by one") this.app.applyQueuedRows();
  }

  private answerSubscribe(checkedAfter: number): void {
    const request = this.app.subscribeRequest;
    if (!request) throw new Error("The app has not subscribed");
    this.reportMissed();
    const sentSinceCheck = this.eventCount > checkedAfter;
    const isCurrent =
      request.position !== null &&
      this.daemon.isAtHead(request.position, checkedAfter) &&
      !(sentSinceCheck && this.conditions.answersBehindOnceSent);
    this.calledCurrentPastNewRows =
      isCurrent && this.daemon.headAfter(checkedAfter) < this.daemon.headAfter(this.eventCount);
    this.steps.push(describeSubscribe(request.position !== null, isCurrent));
    this.attached = true;
    this.checkedAfter = null;
    request.answer({ isCurrent, agent: this.daemon.agentAfter(checkedAfter) });
  }

  private readPage(): PageAnswer {
    const request = this.app.pageRequest;
    if (!request) throw new Error("The app has not asked for a page");
    this.reportMissed();
    const { pageLimit, keepsWholeTurns } = this.conditions;
    return this.daemon.page(request.plan, this.eventCount, pageLimit, keepsWholeTurns);
  }

  private deliverPage(): void {
    const page = this.pageInFlight ?? this.readPage();
    this.pageInFlight = null;
    const request = this.app.pageRequest;
    if (!request) throw new Error("The app no longer waits for this page");
    const dropped = page.hasNewer && request.replacedWhenLonger;
    const ending = dropped ? "; the app drops it and asks for the latest rows" : "";
    this.steps.push(`Page: ${describePage(page)}${ending}.`);
    request.answer(page);
  }

  private async followLiveThenDrop(eventCount: number): Promise<void> {
    await this.catchUpNow();
    while (this.eventCount < eventCount) {
      const next = this.daemon.events[this.eventCount];
      this.eventCount += 1;
      this.deliver(next);
      this.app.applyQueuedRows();
      await appReacts();
    }
    this.app.disconnect();
    this.attached = false;
    await appReacts();
    this.app.connect();
    await appReacts();
  }

  /** Answers everything the app asks for, with nothing happening in between. */
  private async catchUpNow(): Promise<void> {
    for (let answers = this.answers(); answers.length > 0; answers = this.answers()) {
      await this.perform(answers[0]);
    }
    this.steps.length = 0;
  }

  private reportMissed(): void {
    if (this.missed.length === 0) return;
    const missed = this.missed.splice(0).map(describeEvent).join(", ");
    this.steps.push(`The app misses: ${missed}.`);
  }

  private describeStart(): string {
    const { start } = this;
    const head = this.daemon.headAfter(start.eventCount);
    switch (start.kind) {
      case "reload":
        return `The app reloads with a saved copy (${start.copy.how}) while the daemon is at row ${head}.`;
      case "reconnect":
        return `The app followed live up to row ${head}, then the connection drops.`;
      case "first open":
        return `A ${start.device} opens the chat for the first time while the daemon is at row ${head}.`;
    }
  }
}

function describeEvent({ event, live }: RecordedEvent): string {
  return live.seq === undefined ? event.says : `row ${live.seq}, ${event.says}`;
}

function describeSubscribe(asked: boolean, isCurrent: boolean): string {
  if (!asked) return "The app is connected and has no position to compare.";
  return `The app is connected; the daemon says its copy is ${isCurrent ? "current" : "behind"}.`;
}

function describePage({ startCursor, endCursor, hasNewer }: PageAnswer): string {
  const rows = startCursor && endCursor ? `rows ${startCursor.seq} to ${endCursor.seq}` : "no rows";
  return hasNewer ? `${rows}, more follow` : rows;
}
