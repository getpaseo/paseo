import { fileURLToPath } from "node:url";
import type { TypeScriptLoaderMode } from "../ts-loader.js";

export type InternalWorkerRole =
  | "plugin-process"
  | "compiler-worker"
  | "speech-worker"
  | "terminal-worker"
  | "daemon-worker";

export interface InternalWorkerRolePolicy {
  readonly relativeSourceEntry: string;
  readonly relativeBuiltEntry: string;
  readonly tsLoader: Exclude<TypeScriptLoaderMode, "none">;
  readonly envIsolation: "inherit" | "isolated";
  readonly serialization?: "json" | "advanced";
  readonly useSafeWindowsCwd: boolean;
}

const ROLE_POLICIES: Readonly<Record<InternalWorkerRole, InternalWorkerRolePolicy>> = {
  "plugin-process": {
    relativeSourceEntry: "../../plugins/plugin-process.ts",
    relativeBuiltEntry: "../../plugins/plugin-process.js",
    tsLoader: "strip-types",
    envIsolation: "inherit",
    serialization: "advanced",
    useSafeWindowsCwd: true,
  },
  "compiler-worker": {
    relativeSourceEntry: "../../plugins/compiler-worker.ts",
    relativeBuiltEntry: "../../plugins/compiler-worker.js",
    tsLoader: "strip-types",
    envIsolation: "inherit",
    serialization: "advanced",
    useSafeWindowsCwd: false,
  },
  "speech-worker": {
    relativeSourceEntry: "../../speech/providers/local/worker-process.ts",
    relativeBuiltEntry: "../../speech/providers/local/worker-process.js",
    tsLoader: "strip-types",
    envIsolation: "inherit",
    serialization: "advanced",
    useSafeWindowsCwd: false,
  },
  "terminal-worker": {
    relativeSourceEntry: "../../../terminal/terminal-worker-process.ts",
    relativeBuiltEntry: "../../../terminal/terminal-worker-process.js",
    tsLoader: "strip-types",
    envIsolation: "isolated",
    useSafeWindowsCwd: false,
  },
  "daemon-worker": {
    relativeSourceEntry: "../../daemon-worker.ts",
    relativeBuiltEntry: "../../daemon-worker.js",
    tsLoader: "tsx",
    envIsolation: "inherit",
    useSafeWindowsCwd: false,
  },
};

export function getInternalWorkerRolePolicy(role: InternalWorkerRole): InternalWorkerRolePolicy {
  return ROLE_POLICIES[role];
}

export function resolveInternalWorkerEntryPath(
  role: InternalWorkerRole,
  moduleUrl: string | URL = import.meta.url,
): string {
  const policy = ROLE_POLICIES[role];
  const baseHref = typeof moduleUrl === "string" ? moduleUrl : moduleUrl.href;
  const relative = baseHref.endsWith(".ts")
    ? policy.relativeSourceEntry
    : policy.relativeBuiltEntry;
  return fileURLToPath(new URL(relative, baseHref));
}
