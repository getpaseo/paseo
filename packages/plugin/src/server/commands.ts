import { z } from "zod";
import { defineRpc, type PluginRpcPermissions } from "../rpc.js";
import type { PluginHandlerContext, PluginServerContext } from "./contracts.js";

const schema = z.record(z.string(), z.unknown());
const descriptor = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_.-]{0,95}\.v[1-9]\d{0,3}$/),
  effect: z.literal("read"),
  description: z.string().max(500),
  inputSchema: schema,
  outputSchema: schema,
});

export interface PluginCommandDefinition {
  descriptor: z.output<typeof descriptor>;
  execute(input: unknown, context: PluginHandlerContext): Promise<Record<string, unknown>>;
}

/** The same schemas describe a command and validate both sides of its handler. */
export function definePluginCommand<
  Input extends z.ZodObject,
  Output extends z.ZodObject,
>(command: {
  id: string;
  effect: "read";
  description: string;
  input: Input;
  output: Output;
  execute(
    input: z.output<Input>,
    context: PluginHandlerContext,
  ): z.input<Output> | Promise<z.input<Output>>;
}): PluginCommandDefinition {
  return {
    descriptor: descriptor.parse({
      id: command.id,
      effect: command.effect,
      description: command.description,
      inputSchema: z.toJSONSchema(command.input, { io: "input" }),
      outputSchema: z.toJSONSchema(command.output),
    }),
    async execute(input, context) {
      const parsed = await command.input.parseAsync(input);
      return command.output.parseAsync(await command.execute(parsed, context));
    },
  };
}

/** Register once per installation. Discovery and execution share the same caller permissions. */
export function registerPluginCommands(
  server: Pick<PluginServerContext, "handle">,
  options: { permissions?: PluginRpcPermissions; commands: readonly PluginCommandDefinition[] },
): void {
  const { permissions, commands } = options;
  const output = z.strictObject({ reads: z.array(descriptor).max(32) });
  const catalog = output.parse({ reads: commands.map((command) => command.descriptor) });
  if (Buffer.byteLength(JSON.stringify(catalog)) > 65536)
    throw new Error("Plugin command catalog exceeds 64 KiB");
  const handlers = new Map(commands.map((command) => [command.descriptor.id, command.execute]));
  if (handlers.size !== commands.length) throw new Error("Duplicate plugin command ID");

  // Keep the v1 read RPCs scoped to side-effect-free commands. The caller cannot supply a method.
  server.handle(
    defineRpc({
      name: "reads.describe.v1",
      permissions,
      input: z.strictObject({}),
      output,
    }),
    () => catalog,
  );
  server.handle(
    defineRpc({
      name: "reads.query.v1",
      permissions,
      input: z.strictObject({ id: descriptor.shape.id, input: schema }),
      output: z.strictObject({ id: descriptor.shape.id, data: schema }),
    }),
    async ({ id, input }, context) => {
      const execute = handlers.get(id);
      if (!execute) throw new Error("Unknown plugin command");
      if (Buffer.byteLength(JSON.stringify(input)) > 16384)
        throw new Error("Plugin command input exceeds 16 KiB");
      const data = await execute(input, context);
      if (Buffer.byteLength(JSON.stringify(data)) > 524288)
        throw new Error("Plugin command result exceeds 512 KiB");
      return { id, data };
    },
  );
}
