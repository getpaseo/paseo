import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { AccessAvatarPayload, AccessAvatarSource } from "@getpaseo/protocol/messages";
import {
  InvalidSquareImageError,
  validateSquareImage,
  type ValidatedSquareImage,
} from "../../../utils/square-image.js";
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

export interface AppliedAvatar {
  avatarRevision: string | null;
  rollback: () => Promise<void>;
}

// Buffer.from(_, "base64") silently skips characters outside the alphabet, so a
// sloppy payload would decode to something the sender never described.
const STRICT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function validateAvatarUpload(base64Data: string): ValidatedSquareImage {
  if (base64Data.length % 4 !== 0 || !STRICT_BASE64.test(base64Data)) {
    throw new AccessError("invalid_avatar", "Avatar data must be canonical base64");
  }
  try {
    return validateSquareImage(Buffer.from(base64Data, "base64"), { subject: "Avatar" });
  } catch (error) {
    if (error instanceof InvalidSquareImageError) {
      throw new AccessError("invalid_avatar", error.message);
    }
    throw error;
  }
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

  /**
   * Validates the source, then replaces the stored avatar. `rollback` puts back whatever file
   * was there before, for callers whose follow-up database write fails.
   */
  async applySource(accountId: string, source: AccessAvatarSource): Promise<AppliedAvatar> {
    const targetPath = avatarFilePath(this.paseoHome, accountId);
    const upload = source.type === "upload" ? validateAvatarUpload(source.data) : null;
    const previous = await readFile(targetPath).catch((error: unknown) => {
      if (isEnoentError(error)) return null;
      throw error;
    });
    const rollback = async () => {
      if (previous) {
        await writePrivateFileAtomic(targetPath, previous);
        return;
      }
      await rm(targetPath, { force: true });
    };

    if (!upload) {
      await rm(targetPath, { force: true });
      return { avatarRevision: null, rollback };
    }
    await writePrivateFileAtomic(targetPath, upload.bytes);
    return {
      avatarRevision: computeAvatarRevision(upload.mimeType, upload.data),
      rollback,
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
