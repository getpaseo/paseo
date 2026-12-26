import {
  AuthenticationError,
  type AuthFlowContext,
  type AuthStep,
  type AuthenticationSource,
} from "@getpaseo/plugin/server/authentication";
import {
  AuthProblemSchema,
  AuthSourceSchema,
  AuthStatusSchema,
  type AuthSource,
} from "@getpaseo/protocol/messages";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

export type AuthSourceMetadata = Omit<AuthSource, "status">;

export interface ValidatedAuthenticationSource {
  metadata: AuthSourceMetadata;
  credentialBindingKey?: string;
}

export interface AuthenticationFlowCallbacks {
  publish(attemptId: string, step: AuthStep): void;
  requestInput(
    attemptId: string,
    step: AuthStep & { input: { label: string; secret: boolean } },
  ): Promise<string>;
  admitCommit(attemptId: string): Promise<void>;
  saved(attemptId: string): Promise<void>;
}

const credentialBindingKeySchema = z
  .string()
  .min(1, "Authentication source credentialBindingKey must not be empty");

export function validateAuthenticationSource<T extends JsonValue>(
  source: AuthenticationSource<T>,
): ValidatedAuthenticationSource {
  const hasCredential = source.credential !== undefined;
  const hasAcquire = source.acquire !== undefined;
  if (hasCredential !== hasAcquire) {
    throw new Error("Authentication source must define both credential and acquire, or neither");
  }
  if (hasCredential && (!source.credential?.schema || typeof source.acquire !== "function")) {
    throw new Error("Invalid authentication source credential or acquire handler");
  }
  if (
    ![source.status, source.authenticate, source.disconnect].every((fn) => typeof fn === "function")
  ) {
    throw new Error("Invalid authentication source");
  }
  if (source.revoke !== undefined && typeof source.revoke !== "function") {
    throw new Error("Invalid authentication source");
  }

  return validateSourceRegistration({
    metadata: {
      id: source.id,
      label: source.label,
      icon: source.icon,
      ...(source.credential ? { credentialType: source.credential.id } : {}),
      methods: source.methods,
      supportsRevoke: !!source.revoke,
    },
    credentialBindingKey: source.credentialBindingKey,
  });
}

/** The one definition of a valid source registration, shared by the plugin worker and the host. */
export function validateSourceRegistration({
  metadata: raw,
  credentialBindingKey,
}: {
  metadata: unknown;
  credentialBindingKey?: string;
}): ValidatedAuthenticationSource {
  const metadata = AuthSourceSchema.omit({ status: true }).parse(raw);
  if (new Set(metadata.methods.map((method) => method.id)).size !== metadata.methods.length) {
    throw new Error("Duplicate authentication method");
  }
  return {
    metadata,
    credentialBindingKey:
      credentialBindingKey !== undefined
        ? credentialBindingKeySchema.parse(credentialBindingKey)
        : undefined,
  };
}

export async function executeAuthenticationSourceOperation(options: {
  source: AuthenticationSource<JsonValue>;
  operation: "status" | "authenticate" | "acquire" | "disconnect" | "revoke";
  input: unknown;
  signal: AbortSignal;
  flowCallbacks: AuthenticationFlowCallbacks;
}): Promise<unknown> {
  const { source, operation, input, signal, flowCallbacks } = options;
  const context = { signal };

  if (operation === "status") {
    return AuthStatusSchema.parse(await source.status(context));
  }

  if (operation === "acquire") {
    if (!source.credential || !source.acquire) {
      return {
        status: "unavailable",
        message: "Authentication source does not provide credentials",
      };
    }
    const { forceRefresh } = z.object({ forceRefresh: z.boolean() }).parse(input);
    const result = await source.acquire({ ...context, forceRefresh });
    if (result.status !== "available") return AuthProblemSchema.parse(result);
    try {
      const value = z.json().parse(await source.credential.schema.parseAsync(result.value));
      return { ...result, value };
    } catch {
      throw new Error("Credential schema mismatch");
    }
  }

  if (operation === "disconnect") {
    await source.disconnect(context);
    return null;
  }

  if (operation === "revoke") {
    if (!source.revoke) throw new Error("Revocation unavailable");
    await source.revoke(context);
    return null;
  }

  const { attemptId, methodId, isLocalClient } = z
    .object({
      attemptId: z.string(),
      methodId: z.string(),
      isLocalClient: z.boolean().default(false),
    })
    .parse(input);

  let committed = false;
  const flow: AuthFlowContext = {
    get signal() {
      return signal;
    },
    get isLocalClient() {
      return isLocalClient;
    },
    publish(step) {
      signal.throwIfAborted();
      flowCallbacks.publish(attemptId, step);
    },
    async requestInput(step) {
      signal.throwIfAborted();
      return flowCallbacks.requestInput(attemptId, step);
    },
    async commit(save) {
      signal.throwIfAborted();
      await flowCallbacks.admitCommit(attemptId);
      // The host admitted finalization; do not abort the save after admission.
      await save();
      await flowCallbacks.saved(attemptId);
      committed = true;
    },
  };

  try {
    await source.authenticate(methodId, flow);
    if (!committed) throw new Error("Authentication did not save");
    return null;
  } catch (error) {
    if (error instanceof AuthenticationError) {
      return { failure: z.string().min(1).max(1024).parse(error.message) };
    }
    throw error;
  }
}
