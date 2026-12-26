import type { CanUseTool, Query } from "@anthropic-ai/claude-agent-sdk";
import { expect, vi } from "vitest";

import type { ClaudeQueryFactory } from "../query.js";

/**
 * Claude Code's side of the SDK stream. Tests emit frames in the order real Claude Code sends them:
 * a prompt is queued, started, answered by one result, then completed or cancelled.
 */
export class FakeClaude {
  readonly prompts: Array<{ text: string; uuid: string }> = [];
  readonly interrupt = vi.fn(async () => undefined);
  readonly cancelAsyncMessage = vi.fn(async (_uuid: string) => false);
  finishBoot: () => void = () => {};
  private readonly booted: Promise<void>;
  private canUseTool: CanUseTool | undefined;
  private launched = false;
  private readonly frames: unknown[] = [];
  private drainListeners: Array<() => void> = [];
  private wake: () => void = () => {};
  private ended = false;

  constructor(options: { slowBoot?: boolean } = {}) {
    this.booted = new Promise((resolve) => {
      this.finishBoot = resolve;
    });
    if (!options.slowBoot) this.finishBoot();
  }

  readonly queryFactory: ClaudeQueryFactory = ({ prompt, options }) => {
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    if (this.launched) throw new Error("Claude was launched twice");
    this.launched = true;
    this.canUseTool = options?.canUseTool;
    void this.readPrompts(prompt);
    const controls = {
      interrupt: this.interrupt,
      initializationResult: async () => {
        await this.booted;
        return {
          commands: [],
          agents: [],
          output_style: "",
          available_output_styles: [],
          models: [],
          account: {},
        };
      },
      close: () => this.end(),
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
      supportedModels: async () => [],
      supportedCommands: async () => [],
    } satisfies Partial<Query>;
    const { cancelAsyncMessage } = this;
    return Object.assign(this.stream(), controls, { cancelAsyncMessage }) as unknown as Query;
  };

  get isLaunched(): boolean {
    return this.launched;
  }

  emit(...frames: unknown[]): void {
    this.frames.push(...frames);
    this.wake();
  }

  /** Resolves once the session has handled every emitted frame and asks for the next one. */
  drained(): Promise<void> {
    return new Promise((resolve) => {
      this.drainListeners.push(resolve);
      this.wake();
    });
  }

  lifecycle(text: string, state: "queued" | "started" | "completed" | "cancelled"): unknown {
    return { type: "command_lifecycle", command_uuid: this.uuidOf(text), state };
  }

  uuidOf(text: string): string {
    const matches = this.prompts.filter((prompt) => prompt.text === text);
    if (matches.length !== 1) throw new Error(`Claude received ${text} ${matches.length} times`);
    return matches[0].uuid;
  }

  async askPermission(
    toolName: string,
    options: Omit<Parameters<CanUseTool>[2], "signal">,
  ): ReturnType<CanUseTool> {
    if (!this.canUseTool) throw new Error("Claude has no permission callback");
    return this.canUseTool(toolName, {}, { signal: new AbortController().signal, ...options });
  }

  async received(text: string): Promise<void> {
    await vi.waitFor(() => expect(this.prompts.map((prompt) => prompt.text)).toContain(text));
  }

  private end(): void {
    this.ended = true;
    this.wake();
  }

  private async readPrompts(input: AsyncIterable<unknown>): Promise<void> {
    for await (const entry of input) {
      const { message, uuid } = entry as {
        message: { content: Array<{ text: string }> };
        uuid: string;
      };
      this.prompts.push({ text: message.content[0].text, uuid });
    }
  }

  private async *stream(): AsyncGenerator<unknown> {
    while (!this.ended) {
      const frame = this.frames.shift();
      if (frame !== undefined) {
        yield frame;
        continue;
      }
      for (const listener of this.drainListeners.splice(0)) listener();
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}
