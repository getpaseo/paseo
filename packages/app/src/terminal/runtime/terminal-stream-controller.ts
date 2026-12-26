import type { TerminalReplayEvent } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SubscribeTerminalRequest } from "@getpaseo/protocol/messages";
import type { TerminalOutputData } from "@/components/terminal-emulator-contract";
import { i18n } from "@/i18n/i18next";

export type TerminalStreamControllerClient = Pick<
  DaemonClient,
  "observeTerminal" | "sendTerminalInput"
>;

export interface TerminalStreamControllerSize {
  rows: number;
  cols: number;
}

export interface TerminalStreamControllerStatus {
  terminalId: string | null;
  isAttaching: boolean;
  exited: boolean;
  error: string | null;
}

export interface TerminalStreamControllerOptions {
  client: TerminalStreamControllerClient;
  getPreferredSize: () => TerminalStreamControllerSize | null;
  onOutput: (input: { terminalId: string; data: TerminalOutputData }) => void;
  onExit?: (terminalId: string) => void;
  /**
   * Called for every event of a replay in one go, once its end has arrived.
   * On `"end"`, returns a promise that resolves once the renderer commits the replay.
   * Returning `undefined` (for example from an unmounted renderer ref) keeps attach pending.
   */
  onReplay?: (input: { terminalId: string; replay: TerminalReplayEvent }) => Promise<void> | void;
  getRestoreOptions?: () => SubscribeTerminalRequest["restore"] | undefined;
  onStatusChange?: (status: TerminalStreamControllerStatus) => void;
}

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
    let committed: Promise<void> | void = undefined;
    for (const replay of events) committed = onReplay({ terminalId, replay });
    if (committed && typeof (committed as PromiseLike<void>).then === "function") {
      void committed.then(completeReplay, completeReplay);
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
    this.options.onStatusChange?.({
      terminalId,
      isAttaching: false,
      exited: false,
      error: null,
    });
  }

  setTerminal(input: { terminalId: string | null }): void {
    if (this.disposed || input.terminalId === this.terminalId) {
      return;
    }
    const nextTerminalId = input.terminalId;
    this.resetSubscription();
    if (!nextTerminalId) {
      this.options.onStatusChange?.({
        terminalId: null,
        isAttaching: false,
        exited: false,
        error: null,
      });
      return;
    }
    this.terminalId = nextTerminalId;
    this.options.onStatusChange?.({
      terminalId: nextTerminalId,
      isAttaching: true,
      exited: false,
      error: null,
    });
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
          this.resetSubscription();
          this.options.onStatusChange?.({
            terminalId: nextTerminalId,
            isAttaching: false,
            exited: false,
            error: payload.error,
          });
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
    this.resetSubscription();
    this.options.onStatusChange?.({
      terminalId,
      isAttaching: false,
      exited: false,
      error:
        error instanceof Error ? error.message : i18n.t("workspace.terminal.unableToSubscribe"),
    });
  }

  handleTerminalExit(input: { terminalId: string }): void {
    if (this.disposed || input.terminalId !== this.terminalId) {
      return;
    }
    this.options.onExit?.(input.terminalId);
    this.resetSubscription();
    this.options.onStatusChange?.({
      terminalId: input.terminalId,
      isAttaching: false,
      exited: true,
      error: null,
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.resetSubscription();
    this.options.onStatusChange?.({
      terminalId: null,
      isAttaching: false,
      exited: false,
      error: null,
    });
  }
}
