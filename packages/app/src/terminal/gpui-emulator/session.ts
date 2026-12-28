import type { TerminalReplayEvent } from "@getpaseo/client";
import {
  DEFAULT_TERMINAL_INPUT_MODE_STATE,
  type TerminalInputModeState,
} from "@getpaseo/protocol/terminal-input-mode";
import type {
  TerminalFindResult,
  TerminalReplayCommitResult,
  TerminalResizeEvent,
} from "../../components/terminal-emulator-contract";
import type {
  InputModeChange,
  SessionConfig,
  TerminalPalette,
} from "../../../../paseo-ghostty-terminal/src";
import type { TerminalCharacterWidths } from "../character-widths";
import { GhosttySearch, type GhosttySearchNative } from "./find";

/** The native terminals, by session id. */
export interface GhosttyTerminalNative extends GhosttySearchNative {
  createSession(sessionId: string, config: SessionConfig): Promise<void>;
  destroySession(sessionId: string): void;
  writeOutput(sessionId: string, data: Uint8Array): void;
  replayBegin(sessionId: string): void;
  replayData(sessionId: string, data: Uint8Array): void;
  replayEnd(sessionId: string): Promise<void>;
  resize(sessionId: string, cols: number, rows: number): void;
  setTheme(sessionId: string, theme: TerminalPalette): void;
  clear(sessionId: string): void;
  getSelection(sessionId: string): Promise<string>;
  /** Returns how to stop listening. */
  onInputModeChange(listener: (change: InputModeChange) => void): () => void;
}

export interface TerminalGridSize {
  cols: number;
  rows: number;
}

export interface TerminalSessionEvents {
  onResize(event: TerminalResizeEvent): void;
  onReady(isReady: boolean): void;
  onInputModeChange(state: TerminalInputModeState): void;
  onFindResult(result: TerminalFindResult): void;
}

export interface TerminalSessionOptions {
  native: GhosttyTerminalNative;
  streamKey: string;
  characterWidths: TerminalCharacterWidths;
  scrollbackLines: number;
  /** The colors a new terminal starts with. */
  currentTheme(): TerminalPalette;
  events: TerminalSessionEvents;
}

let sessionCount = 0;

/**
 * One native terminal, from the first grid size the view reports until the
 * view lets go of it. The terminal is created at that size so that the replay
 * that follows lands on a grid of the right shape.
 */
export class TerminalSession {
  readonly id: string;
  readonly find: GhosttySearch;
  private readonly options: TerminalSessionOptions;
  private size: TerminalGridSize | null = null;
  private running = false;
  private status: "none" | "creating" | "ready" = "none";
  /** Counts terminals, so that a slow create cannot speak for a later one. */
  private attempt = 0;
  private replaying = false;
  private stopModes: (() => void) | null = null;

  constructor(options: TerminalSessionOptions) {
    sessionCount += 1;
    this.id = `${options.streamKey}#${sessionCount}`;
    this.options = options;
    this.find = new GhosttySearch(options.native, this.id, (result) =>
      options.events.onFindResult(result),
    );
  }

  start(): void {
    const { native, events } = this.options;
    this.running = true;
    this.stopModes = native.onInputModeChange((change) => {
      if (change.sessionId !== this.id) return;
      events.onInputModeChange({
        kittyKeyboardFlags: change.kittyKeyboardFlags,
        win32InputMode: false,
        bracketedPaste: change.bracketedPaste,
      });
    });
    events.onInputModeChange(DEFAULT_TERMINAL_INPUT_MODE_STATE);
    this.find.start();
    void this.create();
  }

  stop(): void {
    this.running = false;
    this.find.stop();
    this.stopModes?.();
    this.stopModes = null;
    if (this.status === "none") return;
    const wasReady = this.status === "ready";
    this.status = "none";
    this.replaying = false;
    this.attempt += 1;
    this.options.native.destroySession(this.id);
    if (wasReady) this.options.events.onReady(false);
  }

  /** Takes the grid the view measured. */
  setSize(size: TerminalGridSize): void {
    this.size = size;
    if (this.status === "none") {
      void this.create();
      return;
    }
    // A replay keeps the dimensions it was recorded at until it ends.
    if (!this.replaying) this.options.native.resize(this.id, size.cols, size.rows);
    this.reportSize({ shouldClaim: false });
  }

  /** Asks the host to give this view's size to the terminal. */
  claimSize(): void {
    this.reportSize({ shouldClaim: true, forceClaim: true });
  }

  reportSize(claim: { shouldClaim: boolean; forceClaim?: boolean }): void {
    if (this.status !== "ready" || !this.size) return;
    this.options.events.onResize({ forceClaim: false, ...claim, ...this.size });
  }

  writeOutput(data: Uint8Array): void {
    this.options.native.writeOutput(this.id, data);
  }

  replay(event: TerminalReplayEvent): Promise<TerminalReplayCommitResult> | void {
    const { native } = this.options;
    if (event.type === "begin") {
      this.replaying = true;
      native.replayBegin(this.id);
      if (event.rows && event.cols) native.resize(this.id, event.cols, event.rows);
      return;
    }
    if (event.type === "data") {
      native.replayData(this.id, event.data);
      return;
    }
    this.replaying = false;
    if (this.status === "none") return Promise.resolve("discarded");
    const attempt = this.attempt;
    if (this.size) native.resize(this.id, this.size.cols, this.size.rows);
    const committed = native.replayEnd(this.id);
    this.reportSize({ shouldClaim: false });
    return committed.then(() =>
      this.status !== "none" && this.attempt === attempt ? "committed" : "discarded",
    );
  }

  setTheme(theme: TerminalPalette): void {
    if (this.status !== "none") this.options.native.setTheme(this.id, theme);
  }

  clear(): void {
    this.options.native.clear(this.id);
  }

  getSelection(): Promise<string> {
    return this.options.native.getSelection(this.id);
  }

  private async create(): Promise<void> {
    const size = this.size;
    if (!this.running || !size || this.status !== "none") return;
    const { native, events, characterWidths, scrollbackLines } = this.options;
    this.status = "creating";
    this.attempt += 1;
    const attempt = this.attempt;
    try {
      await native.createSession(this.id, {
        ...size,
        characterWidths,
        scrollbackLines,
        theme: this.options.currentTheme(),
      });
    } catch (error) {
      if (attempt === this.attempt) this.status = "none";
      console.error("[terminal] could not create a native terminal", error);
      return;
    }
    if (attempt !== this.attempt) return;
    this.status = "ready";
    this.reportSize({ shouldClaim: false });
    events.onReady(true);
  }
}
