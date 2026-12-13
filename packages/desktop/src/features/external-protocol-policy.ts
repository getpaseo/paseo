import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow } from "electron";
import {
  createExternalProtocolPolicy as createSharedExternalProtocolPolicy,
  parsePersistedExternalProtocols,
  serializePersistedExternalProtocols,
  type ExternalProtocolPromptResult,
} from "@getpaseo/protocol/external-protocol-policy";
import { classifyLink, type LinkClassification } from "@getpaseo/protocol/link-classification";

const EXTERNAL_PROTOCOLS_FILENAME = "external-protocols.json";

export type { ExternalProtocolPromptResult, LinkClassification };
export { classifyLink };

export interface ExternalProtocolPromptRequest {
  /** Normalized lowercase protocol including trailing colon, e.g. `"vscode:"`. */
  protocol: string;
  /** Full canonical destination URL, e.g. `"vscode://vscode-remote/..."`. */
  url: string;
  parentWindow: BrowserWindow | null;
}

export type ExternalProtocolPrompter = (
  request: ExternalProtocolPromptRequest,
) => Promise<ExternalProtocolPromptResult>;

export interface ExternalProtocolPolicy {
  classify(rawUrl: unknown): LinkClassification;
  authorize(rawUrl: unknown, options?: { parentWindow?: BrowserWindow | null }): Promise<boolean>;
  listAllowedProtocols(): Promise<string[]>;
  resetAllowedProtocols(): Promise<void>;
}

/**
 * Desktop filesystem-backed external protocol consent policy.
 * Delegates classification and prompt/storage state management to `@getpaseo/protocol`.
 */
export function createExternalProtocolPolicy({
  userDataPath,
  prompt,
  onStorageError,
}: {
  userDataPath: string;
  prompt: ExternalProtocolPrompter;
  onStorageError?: (error: unknown) => void;
}): ExternalProtocolPolicy {
  const filePath = path.join(userDataPath, EXTERNAL_PROTOCOLS_FILENAME);

  return createSharedExternalProtocolPolicy<{ parentWindow?: BrowserWindow | null } | undefined>({
    storage: {
      async load(): Promise<readonly string[]> {
        try {
          const raw = await readFile(filePath, "utf8");
          return parsePersistedExternalProtocols(raw);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
          }
          throw error;
        }
      },
      async save(protocols: readonly string[]): Promise<void> {
        const tempFilePath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
        try {
          await mkdir(userDataPath, { recursive: true });
          await writeFile(tempFilePath, serializePersistedExternalProtocols(protocols), {
            encoding: "utf8",
            mode: 0o600,
          });
          await rename(tempFilePath, filePath);
        } finally {
          await rm(tempFilePath, { force: true });
        }
      },
    },
    prompt: ({ protocol, url, context }) =>
      prompt({
        protocol,
        url,
        parentWindow: context?.parentWindow ?? null,
      }),
    onStorageError,
  });
}
