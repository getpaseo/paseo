import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { Command } from "commander";
import { isCancel, select } from "@clack/prompts";
import { createReadStream } from "node:fs";
import type { AuthSource } from "@getpaseo/protocol/messages";
import {
  withOutput,
  type CommandOptions,
  type OutputSchema,
  type ListResult,
  type SingleResult,
} from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { connectToDaemon, buildDaemonConnectionCommandError } from "../../utils/client.js";
import { describeAttempt, observeFlow, receipt, type AttemptReceipt } from "./internal/flow.js";

function sourceDetail(source: AuthSource): string {
  const status = source.status;
  if (status.status === "connected") {
    let via: string | undefined;
    if (status.via === "env_override") {
      via = status.envKey ? `env_override (${status.envKey})` : "env_override";
    }
    const base = [status.accountLabel, via].filter(Boolean).join(" · ");
    if (!status.expiresAt) return base;
    return [base, `(expires ${status.expiresAt})`].filter(Boolean).join(" ");
  }
  if (status.status === "sign_in_required") return status.reason;
  return status.message;
}
const sourceSchema: OutputSchema<AuthSource> = {
  idField: "id",
  columns: [
    { header: "SOURCE", field: "id" },
    { header: "LABEL", field: "label" },
    { header: "STATUS", field: (source) => source.status.status },
    { header: "DETAIL", field: sourceDetail },
    {
      header: "METHODS",
      field: (source) => source.methods.map((method) => `${method.id}: ${method.label}`).join(", "),
    },
    { header: "REVOKE", field: "supportsRevoke" },
  ],
};
const attemptSchema: OutputSchema<AttemptReceipt> = {
  idField: "attemptId",
  columns: [],
  renderHuman: (output) => {
    if (output.type !== "single") return "";
    const value = output.data;
    return [
      value.attempt
        ? describeAttempt(value.attempt)
        : `Attempt ${value.attemptId}: outcome unknown`,
      ...(value.error ? [value.error] : []),
      ...(value.outcome
        ? [
            `Cancellation: ${value.outcome}${value.outcome === "too_late" ? "; finalization was admitted. Its result may still be unknown." : ""}`,
          ]
        : []),
      "Use the same daemon target and CLI home for follow-up commands:",
      value.next.observe,
      ...(value.next.input ? [value.next.input] : []),
      value.next.cancel,
    ].join("\n");
  },
};
interface SourceReceipt {
  sourceId: string;
  status: string;
}
const actionSchema: OutputSchema<SourceReceipt> = {
  idField: "sourceId",
  columns: [
    { header: "SOURCE", field: "sourceId" },
    { header: "STATUS", field: "status" },
  ],
};
function human(options: CommandOptions): boolean {
  return (
    !options.json &&
    !options.quiet &&
    (!options.format || options.format === "table" || String(options.format) === "cli")
  );
}
function interactive(options: CommandOptions): boolean {
  return human(options) && process.stdin.isTTY === true && process.stderr.isTTY === true;
}
async function connect(options: CommandOptions) {
  return connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    throw buildDaemonConnectionCommandError({ target: options.daemonTarget, error });
  });
}
function result(value: AttemptReceipt): SingleResult<AttemptReceipt> {
  return { type: "single", data: value, schema: attemptSchema };
}
async function begin({
  sourceId,
  options,
  wait,
}: {
  sourceId: string;
  options: CommandOptions;
  wait: boolean;
}) {
  const client = await connect(options);
  try {
    const source = (await client.authentication.listSources()).sources.find(
      (item) => item.id === sourceId,
    );
    if (!source)
      throw {
        code: "AUTH_SOURCE_MISSING",
        message: `Authentication source unavailable: ${sourceId}. Use paseo auth ls.`,
      };
    let methodId = typeof options.method === "string" ? options.method : undefined;
    if (!methodId && source.methods.length === 1) methodId = source.methods[0]!.id;
    if (!methodId && interactive(options)) {
      const chosen = await select({
        message: `Sign in to ${source.label}`,
        options: source.methods.map((method) => ({ value: method.id, label: method.label })),
        output: process.stderr,
      });
      if (isCancel(chosen)) {
        process.exitCode = 130;
        return {
          type: "single" as const,
          data: { sourceId, status: "cancelled before starting" },
          schema: actionSchema,
        };
      }
      methodId = chosen;
    }
    if (!methodId || !source.methods.some((method) => method.id === methodId))
      throw {
        code: "AUTH_METHOD_REQUIRED",
        message: `Choose --method: ${source.methods.map((method) => method.id).join(", ")}`,
      };
    const startOptions = options.open === false ? { isLocalClient: false } : undefined;
    const { attempt } = await client.authentication
      .start(sourceId, methodId, startOptions)
      .catch((error: unknown) => {
        if (!(error instanceof DaemonConnectionError)) throw error;
        throw {
          code: "AUTH_START_UNCONFIRMED",
          message:
            "Sign-in start could not be confirmed. Its result is unknown; check source status before starting another login.",
          details: { sourceId },
        };
      });
    // Print the receipt before waiting so interruption/offline recovery retains its ID.
    if (wait && human(options))
      process.stderr.write(
        `Attempt ${attempt.id}. Resume: paseo auth observe ${attempt.id} --wait (same target and CLI home).\n`,
      );
    return result(
      await observeFlow(client, attempt.id, {
        wait,
        interactive: wait && interactive(options),
        human: human(options),
        openBrowser: wait && interactive(options) && options.open !== false,
      }),
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

const MAX_INPUT_CHARACTERS = 16384;
// UTF-8 uses at most four bytes per character, so no valid input is larger than this.
const MAX_INPUT_BYTES = MAX_INPUT_CHARACTERS * 4;

async function readBounded(source: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    const buffer = Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_INPUT_BYTES) throw inputTooLarge();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function inputTooLarge() {
  return {
    code: "AUTH_INPUT_TOO_LARGE",
    message: `Input exceeds the ${MAX_INPUT_CHARACTERS}-character limit.`,
  };
}

async function readInput(options: CommandOptions): Promise<string> {
  if ((options.stdin === true) === (typeof options.file === "string"))
    throw {
      code: "AUTH_INPUT_REQUIRED",
      message:
        "Select exactly one of --stdin or --file <path>. Values are never accepted as arguments.",
    };
  let value: string;
  if (typeof options.file === "string") {
    // Stream with the same bound as stdin so a huge or endless file never loads into memory.
    const file = createReadStream(options.file);
    try {
      value = await readBounded(file);
    } finally {
      file.destroy();
    }
  } else {
    if (process.stdin.isTTY)
      throw {
        code: "AUTH_INPUT_REQUIRED",
        message:
          "Pipe input to --stdin, use --file, or use auth observe --wait for masked terminal input.",
      };
    value = await readBounded(process.stdin);
  }
  // Remove only a terminal line ending; spaces within a credential are meaningful.
  value = value.replace(/\r?\n$/, "");
  if (value.length > MAX_INPUT_CHARACTERS) throw inputTooLarge();
  return value;
}

export function createAuthCommand(): Command {
  const auth = new Command("auth").description(
    "Sign in to plugin authentication sources (separate from daemon pairing)",
  );
  const command = (name: string, description: string) =>
    addJsonAndDaemonHostOptions(auth.command(name).description(description));
  command("ls", "List sources, status and sign-in methods").action(
    withOutput(
      async (options: CommandOptions, _command: Command): Promise<ListResult<AuthSource>> => {
        const client = await connect(options);
        try {
          return {
            type: "list" as const,
            data: (await client.authentication.listSources()).sources,
            schema: sourceSchema,
          };
        } finally {
          await client.close().catch(() => undefined);
        }
      },
    ),
  );
  for (const name of ["login", "start"] as const) {
    command(
      name,
      name === "login"
        ? "Sign in, wait and respond to prompts"
        : "Start sign-in and return an attempt receipt",
    )
      .argument("<source-id>")
      .option("--method <id>", "Source method ID (required when several methods exist)")
      .option("--no-open", "Print browser links without opening a local browser")
      .action(
        withOutput<AttemptReceipt | SourceReceipt, [string]>(
          async (sourceId: string, options: CommandOptions, _command: Command) =>
            begin({ sourceId, options, wait: name === "login" }),
        ),
      );
  }
  command("observe", "Observe or resume the same attempt; does not start a login")
    .argument("<attempt-id>")
    .option("--wait", "Wait for completion; prompt only on a human TTY")
    .option("--no-open", "Print browser links without opening a local browser")
    .action(
      withOutput(async (id: string, options: CommandOptions, _command: Command) => {
        const client = await connect(options);
        try {
          return result(
            await observeFlow(client, id, {
              wait: options.wait === true,
              interactive: interactive(options),
              human: human(options),
              openBrowser: options.wait === true && interactive(options) && options.open !== false,
            }),
          );
        } finally {
          await client.close().catch(() => undefined);
        }
      }),
    );
  command("input", "Submit the current prompt using stdin or a UTF-8 file")
    .argument("<attempt-id>")
    .requiredOption("--prompt <id>", "Prompt ID from observe; stale prompts are rejected")
    .option("--stdin", "Read input from a pipe")
    .option("--file <path>", "Read input from a local file")
    .action(
      withOutput(async (id: string, options: CommandOptions, _command: Command) => {
        const value = await readInput(options);
        const client = await connect(options);
        try {
          const response = await client.authentication
            .input(id, String(options.prompt), value)
            .catch((error: unknown) => {
              throw {
                code: "AUTH_INPUT_UNCONFIRMED",
                message: error instanceof Error ? error.message : "Input could not be confirmed.",
                details: `Observe ${id} before retrying; the reply may have been lost.`,
              };
            });
          return result(receipt(response.attempt));
        } finally {
          await client.close().catch(() => undefined);
        }
      }),
    );
  command("cancel", "Request cancellation; admitted finalization returns too_late")
    .argument("<attempt-id>")
    .action(
      withOutput(async (id: string, options: CommandOptions, _command: Command) => {
        const client = await connect(options);
        try {
          const response = await client.authentication.cancel(id);
          if (response.outcome === "too_late") process.exitCode = 2;
          return result(receipt(response.attempt, response.outcome));
        } finally {
          await client.close().catch(() => undefined);
        }
      }),
    );
  for (const name of ["disconnect", "revoke"] as const) {
    command(
      name,
      name === "disconnect"
        ? "Clear local source login; existing sessions can retain issued credentials"
        : "Revoke remotely and clear local login on success, if supported",
    )
      .argument("<source-id>")
      .action(
        withOutput(async (sourceId: string, options: CommandOptions, _command: Command) => {
          const client = await connect(options);
          try {
            await client.authentication[name](sourceId);
            return {
              type: "single" as const,
              data: { sourceId, status: name === "disconnect" ? "disconnected" : "revoked" },
              schema: actionSchema,
            };
          } finally {
            await client.close().catch(() => undefined);
          }
        }),
      );
  }
  return auth;
}
