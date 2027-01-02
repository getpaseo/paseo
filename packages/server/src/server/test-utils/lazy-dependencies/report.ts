/** Heavy packages the daemon loads on first use, never while booting. */
export const DEFERRED_DEPENDENCIES = [
  "@anthropic-ai/claude-agent-sdk",
  "@modelcontextprotocol/node",
  "@modelcontextprotocol/sdk/dist/esm/client",
  "@modelcontextprotocol/server",
  "ajv",
  "markdown-it",
  "openai",
  "parse5",
  "pngjs",
  "qrcode",
] as const;

export type DeferredDependency = (typeof DEFERRED_DEPENDENCIES)[number];

export interface FirstUse {
  loaded: DeferredDependency[];
  results: unknown[];
}

export interface LazyDependencyReport {
  atBoot: DeferredDependency[];
  firstUses: Record<string, FirstUse>;
}
