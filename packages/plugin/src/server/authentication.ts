import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { ZodType } from "zod";
import type { PluginCleanup } from "../contracts.js";
import type {
  AuthStatus,
  AuthProblem,
  AuthStep as WireAuthStep,
} from "@getpaseo/protocol/messages";
export type { AuthStatus, AuthProblem };
export interface CredentialType<T extends JsonValue> {
  id: string;
  schema: ZodType<T>;
}
export type CredentialResult<T> =
  | { status: "available"; value: T; expiresAt?: string }
  | AuthProblem;
export type AuthAction = WireAuthStep["actions"][number];
export interface AuthStep {
  message: string;
  actions: readonly AuthAction[];
  expiresAt?: string;
}
export interface AuthContext {
  signal: AbortSignal;
}
export interface AuthFlowContext extends AuthContext {
  readonly isLocalClient: boolean;
  publish(step: AuthStep): void;
  requestInput(step: AuthStep & { input: { label: string; secret: boolean } }): Promise<string>;
  commit(save: () => Promise<void>): Promise<void>;
}
interface AuthenticationSourceBase {
  id: string;
  label: string;
  icon?: string;
  credentialBindingKey?: string;
  methods: readonly { id: string; label: string }[];
  status(context: AuthContext): Promise<AuthStatus>;
  authenticate(methodId: string, flow: AuthFlowContext): Promise<void>;
  disconnect(context: AuthContext): Promise<void>;
  revoke?(context: AuthContext): Promise<void>;
}

export type AuthenticationSource<T extends JsonValue = never> = AuthenticationSourceBase &
  (
    | {
        credential: CredentialType<T>;
        acquire(context: AuthContext & { forceRefresh: boolean }): Promise<CredentialResult<T>>;
      }
    | {
        credential?: undefined;
        acquire?: undefined;
      }
  );
export interface PluginAuthentication {
  acquire<T extends JsonValue>(request: {
    sourceId: string;
    credential: CredentialType<T>;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<CredentialResult<T>>;
  onChanged(sourceId: string, listener: () => void): PluginCleanup;
}

/** Deliberate, credential-free guidance displayed only on the initiating sign-in attempt. */
export class AuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthenticationError";
  }
}
