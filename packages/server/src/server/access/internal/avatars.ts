import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { AccessAvatarPayload, AccessAvatarSource } from "@getpaseo/protocol/messages";
import { InvalidSquareImageError, validateSquareImage } from "../../../utils/square-image.js";
import { writePrivateFileAtomic } from "../../private-files.js";
import { sha256Hex } from "./crypto.js";
import { AccessError } from "./errors.js";

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function avatarFilePath(paseoHome: string, accountId: string): string {
  return path.join(paseoHome, "accounts", "avatars", `${sha256Hex(accountId)}.bin`);
}

export function computeAvatarRevision(mimeType: string, base64Data: string): string {
  return `custom:${sha256Hex(`${mimeType}\0${base64Data}`)}`;
}

/**
 * Instance-scoped owner of account avatar files on disk. Serializes writes per `accountId`
 * and never stores raw image bytes in SQLite.
 */
export class AccountAvatarStore {
  private readonly inFlightSaves = new Map<string, Promise<unknown>>();

  constructor(private readonly paseoHome: string) {}

  serialize<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.inFlightSaves.get(accountId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.inFlightSaves.set(accountId, next);
    return next.finally(() => {
      if (this.inFlightSaves.get(accountId) === next) {
        this.inFlightSaves.delete(accountId);
      }
    });
  }

  async applySource(
    accountId: string,
    source: AccessAvatarSource,
  ): Promise<{ avatarRevision: string | null }> {
    const targetPath = avatarFilePath(this.paseoHome, accountId);
    if (source.type === "default") {
      await rm(targetPath, { force: true });
      return { avatarRevision: null };
    }

    let validated: ReturnType<typeof validateSquareImage>;
    try {
      validated = validateSquareImage(Buffer.from(source.data, "base64"), { subject: "Avatar" });
    } catch (error) {
      if (error instanceof InvalidSquareImageError) {
        throw new AccessError("invalid_avatar", error.message);
      }
      throw error;
    }

    await writePrivateFileAtomic(targetPath, validated.bytes);
    return {
      avatarRevision: computeAvatarRevision(validated.mimeType, validated.data),
    };
  }

  async remove(accountId: string): Promise<void> {
    await rm(avatarFilePath(this.paseoHome, accountId), { force: true });
  }

  async read(accountId: string): Promise<AccessAvatarPayload | null> {
    try {
      const bytes = await readFile(avatarFilePath(this.paseoHome, accountId));
      const validated = validateSquareImage(bytes, { subject: "Avatar" });
      return {
        data: validated.data,
        mimeType: validated.mimeType,
      };
    } catch (error) {
      if (isEnoentError(error) || error instanceof InvalidSquareImageError) {
        return null;
      }
      throw error;
    }
  }
}
