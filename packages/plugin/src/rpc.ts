import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";

export const DEFAULT_PLUGIN_RPC_PERMISSIONS: readonly DaemonPermission[] = Object.freeze([
  "daemon.manage",
]);

export interface PluginRpcContract<
  InputSchema extends ZodType = ZodType,
  OutputSchema extends ZodType = ZodType,
> {
  name: string;
  input: InputSchema;
  output: OutputSchema;
  /** Required daemon permissions (caller must hold at least one). Defaults to `["daemon.manage"]`. */
  permissions?: readonly DaemonPermission[];
}

/**
 * `z.instanceof(Uint8Array)` infers `Uint8Array<ArrayBuffer>`; values crossing the wire accept any
 * `Uint8Array`, including a `Buffer` or a view of a shared buffer.
 */
export type PluginWireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;

export type RpcInput<Contract extends PluginRpcContract> = ZodOutput<Contract["input"]>;
export type RpcOutput<Contract extends PluginRpcContract> = ZodInput<Contract["output"]>;

interface RpcDefinition<InputSchema extends ZodType, OutputSchema extends ZodType> {
  name: string;
  input: InputSchema;
  output: OutputSchema;
  /** Required daemon permissions (caller must hold at least one). Defaults to `["daemon.manage"]`. */
  permissions?: DaemonPermission | readonly DaemonPermission[];
}

const RPC_NAME = /^[a-z][a-z0-9._-]*$/;

function normalizeContractPermissions(
  permissions: DaemonPermission | readonly DaemonPermission[] | undefined,
  label: string,
): readonly DaemonPermission[] {
  if (permissions === undefined) return DEFAULT_PLUGIN_RPC_PERMISSIONS;
  const list = typeof permissions === "string" ? [permissions] : [...new Set(permissions)];
  if (list.length === 0) {
    throw new Error(`${label} permissions cannot be empty`);
  }
  for (const permission of list) {
    if (typeof permission !== "string" || permission.length === 0) {
      throw new Error(`Invalid permission in ${label}: ${String(permission)}`);
    }
  }
  return list;
}

export function defineRpc<InputSchema extends ZodType, OutputSchema extends ZodType>(
  definition: RpcDefinition<InputSchema, OutputSchema>,
): PluginRpcContract<InputSchema, OutputSchema> {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin RPC method: ${definition.name}`);
  return {
    ...definition,
    name,
    permissions: normalizeContractPermissions(definition.permissions, `plugin RPC ${name}`),
  };
}

export async function callPluginRpc<InputSchema extends ZodType, OutputSchema extends ZodType>(
  contract: PluginRpcContract<InputSchema, OutputSchema>,
  invoke: (method: string, input: unknown) => Promise<unknown>,
  input: PluginWireInput<ZodInput<InputSchema>>,
): Promise<ZodOutput<OutputSchema>> {
  const output = await invoke(contract.name, input);
  return contract.output.parseAsync(output);
}

export interface PluginSubscriptionContract<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> {
  name: string;
  input: InputSchema;
  event: EventSchema;
  /** Required daemon permissions (caller must hold at least one). Defaults to `["daemon.manage"]`. */
  permissions?: readonly DaemonPermission[];
}

export type SubscriptionInput<Contract extends PluginSubscriptionContract> = ZodOutput<
  Contract["input"]
>;
export type SubscriptionEvent<Contract extends PluginSubscriptionContract> = ZodOutput<
  Contract["event"]
>;

interface SubscriptionDefinition<InputSchema extends ZodType, EventSchema extends ZodType> {
  name: string;
  input: InputSchema;
  event: EventSchema;
  /** Required daemon permissions (caller must hold at least one). Defaults to `["daemon.manage"]`. */
  permissions?: DaemonPermission | readonly DaemonPermission[];
}

export function defineSubscription<InputSchema extends ZodType, EventSchema extends ZodType>(
  definition: SubscriptionDefinition<InputSchema, EventSchema>,
): PluginSubscriptionContract<InputSchema, EventSchema> {
  const name = definition.name.trim();
  if (!RPC_NAME.test(name)) throw new Error(`Invalid plugin subscription: ${definition.name}`);
  return {
    ...definition,
    name,
    permissions: normalizeContractPermissions(
      definition.permissions,
      `plugin subscription ${name}`,
    ),
  };
}

/** One subscription from a client surface. Calling it or `release()` ends it. */
export type PluginSubscriptionHandle = (() => void) & {
  /** Resolves once the plugin acknowledged the subscription; rejects if it refused. */
  readonly ready: Promise<void>;
  release(): Promise<void>;
};

export interface PluginSubscriptionObserver {
  event(event: unknown): void;
  closed(error?: Error): void;
}

export interface PluginSubscriptionClosed {
  /** Set when the plugin's handler failed, the plugin stopped, or an event failed validation. */
  error?: Error;
}

export interface PluginSubscribeOptions {
  /** Aborting releases the subscription. */
  signal?: AbortSignal;
  /** Runs once when the daemon closes the subscription. Not called after a release. */
  onClosed?: (closed: PluginSubscriptionClosed) => void;
}

export function subscribePluginRpc<InputSchema extends ZodType, EventSchema extends ZodType>(
  contract: PluginSubscriptionContract<InputSchema, EventSchema>,
  subscribe: (
    method: string,
    input: unknown,
    observer: PluginSubscriptionObserver,
  ) => PluginSubscriptionHandle,
  input: PluginWireInput<ZodInput<InputSchema>>,
  onEvent: (event: ZodOutput<EventSchema>) => void,
  options: PluginSubscribeOptions = {},
): PluginSubscriptionHandle {
  // The plugin parses the input into the schema's output, so it receives the input as given.
  contract.input.parse(input);
  let closed = false;
  function close(error?: Error) {
    if (closed) return;
    closed = true;
    options.onClosed?.(error ? { error } : {});
  }
  const handle = subscribe(contract.name, input, {
    event(event) {
      if (closed) return;
      const parsed = contract.event.safeParse(event);
      if (parsed.success) return onEvent(parsed.data);
      handle();
      close(new Error(`Plugin subscription ${contract.name} sent an invalid event`));
    },
    closed: close,
  });
  if (options.signal) {
    if (options.signal.aborted) handle();
    else options.signal.addEventListener("abort", () => handle(), { once: true });
  }
  return handle;
}
