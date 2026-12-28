import type { TerminalReplayEvent } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SubscribeTerminalRequest } from "@getpaseo/protocol/messages";
import type {
  TerminalOutputData,
  TerminalReplayCommitResult,
} from "@/components/terminal-emulator-contract";
import { i18n } from "@/i18n/i18next";

export type TerminalStreamControllerClient = Pick<
  DaemonClient,
  "observeTerminal" | "sendTerminalInput"
>;

export interface TerminalStreamControllerSize {
  rows: number;
  cols: number;
}

export type TerminalStreamControllerStatus =
  | { status: "idle" }
  | { status: "attaching"; terminalId: string }
  | { status: "attached"; terminalId: string }
  | { status: "exited"; terminalId: string }
  | { status: "missing"; terminalId: string; error: string }
  | { status: "failed"; terminalId: string; error: string };

export interface TerminalStreamControllerOptions {
  client: TerminalStreamControllerClient;
  getPreferredSize: () => TerminalStreamControllerSize | null;
  onOutput: (input: { terminalId: string; data: TerminalOutputData }) => void;
  onExit?: (terminalId: string) => void;
  /**
   * Called for every event of a replay in one go, once its end has arrived.
   * On `"end"`, returns a promise settling with `"committed"` once the renderer applied the
   * replacement view. `"discarded"`, a rejection, or `undefined` keeps attach pending.
   */
  onReplay?: (input: {
    terminalId: string;
    replay: TerminalReplayEvent;
  }) => Promise<TerminalReplayCommitResult> | void;
  getRestoreOptions?: () => SubscribeTerminalRequest["restore"] | undefined;
  onStatusChange?: (status: TerminalStreamControllerStatus) => void;
}

/** The host sends this text and no code. */
const TERMINAL_NOT_FOUND = "Terminal not found";

export class TerminalStreamController {
  private subscription: ReturnType<DaemonClient["observeTerminal"]> | null = null;
  private terminalId: string | null = null;
  // A replay starts by erasing the screen. Held until it is whole, it cannot leave a kept
  // terminal blank while it downloads, or half drawn when the connection drops again.
  private replay: TerminalReplayEvent[] = [];
  private ready = false;
  private awaitingReplay = false;
  private replayGeneration = 0;
  private disposed = false;

  constructor(private readonly options: TerminalStreamControllerOptions) {}

  private receive: Parameters<DaemonClient["observeTerminal"]>[1] = (event) => {
    if (this.disposed || event.terminalId !== this.terminalId) {
      return;
    }
    if (event.type === "replay") {
      this.receiveReplay(event.terminalId, event.replay);
      return;
    }
    if (event.type === "output" && event.data.length > 0) {
      this.options.onOutput({ terminalId: event.terminalId, data: event.data });
    }
  };

  private receiveReplay(terminalId: string, event: TerminalReplayEvent): void {
    if (event.type === "begin") this.replay = [];
    this.replay.push(event);
    if (event.type !== "end") return;
    const events = this.replay;
    this.replay = [];
    const subscription = this.subscription;
    const generation = ++this.replayGeneration;
    const completeReplay = () => {
      if (
        this.disposed ||
        !subscription ||
        this.subscription !== subscription ||
        this.replayGeneration !== generation ||
        !this.awaitingReplay
      ) {
        return;
      }
      this.awaitingReplay = false;
      this.finishAttachIfReady(subscription, terminalId);
    };
    const onReplay = this.options.onReplay;
    if (!onReplay) {
      completeReplay();
      return;
    }
    let committed: Promise<TerminalReplayCommitResult> | void = undefined;
    for (const replay of events) committed = onReplay({ terminalId, replay });
    if (
      committed &&
      typeof (committed as PromiseLike<TerminalReplayCommitResult>).then === "function"
    ) {
      void committed.then(
        (result) => {
          if (result === "committed") completeReplay();
          return result;
        },
        () => {
          // A rejected replay commit did not replace the view; keep attach pending.
        },
      );
    }
  }

  private resetSubscription(): void {
    this.terminalId = null;
    this.replay = [];
    this.ready = false;
    this.awaitingReplay = false;
    this.replayGeneration += 1;
    void this.subscription?.release().catch(console.error);
    this.subscription = null;
  }

  private finishAttachIfReady(
    subscription: ReturnType<DaemonClient["observeTerminal"]>,
    terminalId: string,
  ): void {
    if (this.disposed || this.subscription !== subscription || !this.ready || this.awaitingReplay) {
      return;
    }
    this.options.onStatusChange?.({ status: "attached", terminalId });
  }

  setTerminal(input: { terminalId: string | null }): void {
    if (this.disposed || input.terminalId === this.terminalId) {
      return;
    }
    const nextTerminalId = input.terminalId;
    this.resetSubscription();
    if (!nextTerminalId) {
      this.options.onStatusChange?.({ status: "idle" });
      return;
    }
    this.terminalId = nextTerminalId;
    this.options.onStatusChange?.({ status: "attaching", terminalId: nextTerminalId });
    let subscription: ReturnType<DaemonClient["observeTerminal"]>;
    try {
      const restore = this.options.getRestoreOptions?.();
      this.awaitingReplay = restore?.mode !== "live";
      const preferredSize = restore?.size ?? this.options.getPreferredSize();
      if (preferredSize)
        this.options.client.sendTerminalInput(nextTerminalId, {
          type: "resize",
          ...preferredSize,
          intent: "claim",
        });
      subscription = this.options.client.observeTerminal(
        nextTerminalId,
        this.receive,
        restore ? { restore } : undefined,
      );
    } catch (error) {
      this.failAttach(nextTerminalId, error);
      return;
    }
    this.subscription = subscription;
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "terminal_stream_exit" || this.subscription !== subscription) return;
        if (message.payload.error)
          this.failAttach(nextTerminalId, new Error(message.payload.error));
        else this.handleTerminalExit({ terminalId: nextTerminalId });
      },
    });
    void subscription.ready
      .then((payload) => {
        if (this.disposed || this.subscription !== subscription) {
          return;
        }
        if (payload.error) {
          this.failAttach(nextTerminalId, payload.error);
          return;
        }
        this.ready = true;
        this.finishAttachIfReady(subscription, nextTerminalId);
        return;
      })
      .catch((error: unknown) => {
        if (this.disposed || this.subscription !== subscription) {
          return;
        }
        this.failAttach(nextTerminalId, error);
      });
  }

  private failAttach(terminalId: string, error: unknown): void {
    let message: string;
    if (error instanceof Error) message = error.message;
    else if (typeof error === "string") message = error;
    else message = i18n.t("workspace.terminal.unableToSubscribe");
    this.resetSubscription();
    this.options.onStatusChange?.(
      message === TERMINAL_NOT_FOUND
        ? { status: "missing", terminalId, error: message }
        : { status: "failed", terminalId, error: message },
    );
  }

  handleTerminalExit(input: { terminalId: string }): void {
    if (this.disposed || input.terminalId !== this.terminalId) {
      return;
    }
    this.options.onExit?.(input.terminalId);
    this.resetSubscription();
    this.options.onStatusChange?.({ status: "exited", terminalId: input.terminalId });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.resetSubscription();
    this.options.onStatusChange?.({ status: "idle" });
  }
}
