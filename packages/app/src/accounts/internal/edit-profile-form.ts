import { Buffer } from "buffer";
import type { AccessAvatarSource } from "@getpaseo/protocol/access";
import { messageOf } from "./message-of";

/** Mirrors the host: `AccessAccountUpdateRequestSchema` and the avatar upload rules. */
export const MAX_NAME_LENGTH = 128;
export const MAX_AVATAR_BYTES = 512 * 1024;

export interface EditProfileSnapshot {
  label: string;
  /** Null when the account has no image of its own. */
  avatarRevision: string | null;
  /** The image on screen today, if it has loaded. */
  currentAvatarUri: string | null;
}

/** What one save has to send. A null field is a field the user left alone. */
export interface ProfileSubmission {
  label: string | null;
  avatar: AccessAvatarSource | null;
}

export type ProfileFormError =
  /** A picked file the host would refuse, caught before anything is sent. */
  | { scope: "avatar"; reason: "unsupported" | "tooLarge" }
  /** What the host said when a save failed. */
  | { scope: "name" | "avatar"; message: string };

export interface EditProfileFormState {
  name: string;
  /** The image the avatar tile draws, null for the account's initial. */
  previewUri: string | null;
  canUseInitials: boolean;
  canSubmit: boolean;
  error: ProfileFormError | null;
  submission: ProfileSubmission;
}

export interface EditProfileForm {
  getState(): EditProfileFormState;
  subscribe(listener: () => void): () => void;
  setName(name: string): void;
  pickImage(bytes: Uint8Array): void;
  useInitials(): void;
  setError(error: ProfileFormError | null): void;
}

type AvatarChoice =
  | { kind: "unchanged" }
  | { kind: "initials" }
  | { kind: "upload"; mimeType: string; data: string };

const IMAGE_SIGNATURES: { mimeType: string; matches(bytes: Uint8Array): boolean }[] = [
  { mimeType: "image/png", matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47]) },
  { mimeType: "image/jpeg", matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { mimeType: "image/gif", matches: (b) => startsWith(b, [0x47, 0x49, 0x46, 0x38]) },
  {
    mimeType: "image/webp",
    matches: (b) =>
      startsWith(b, [0x52, 0x49, 0x46, 0x46]) &&
      startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  },
  { mimeType: "image/x-icon", matches: (b) => startsWith(b, [0, 0, 1, 0]) },
];

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

export function openEditProfileForm(snapshot: EditProfileSnapshot): EditProfileForm {
  let name = snapshot.label;
  let choice: AvatarChoice = { kind: "unchanged" };
  let error: ProfileFormError | null = null;
  const listeners = new Set<() => void>();

  function deriveSubmission(): ProfileSubmission {
    const trimmed = name.trim();
    const validName = trimmed.length > 0 && trimmed.length <= MAX_NAME_LENGTH;
    return {
      label: validName && trimmed !== snapshot.label ? trimmed : null,
      avatar: deriveAvatar(),
    };
  }

  function deriveAvatar(): AccessAvatarSource | null {
    if (choice.kind === "upload") return { type: "upload", data: choice.data };
    if (choice.kind === "initials") return { type: "default" };
    return null;
  }

  function derivePreview(): string | null {
    if (choice.kind === "upload") return `data:${choice.mimeType};base64,${choice.data}`;
    if (choice.kind === "initials") return null;
    return snapshot.currentAvatarUri;
  }

  function deriveState(): EditProfileFormState {
    const submission = deriveSubmission();
    const hasImage =
      choice.kind === "upload" || (choice.kind === "unchanged" && snapshot.avatarRevision !== null);
    return {
      name,
      previewUri: derivePreview(),
      canUseInitials: hasImage,
      canSubmit: submission.label !== null || submission.avatar !== null,
      error,
      submission,
    };
  }

  let state = deriveState();

  function publish(): void {
    state = deriveState();
    for (const listener of listeners) listener();
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setName: (next) => {
      name = next;
      error = null;
      publish();
    },
    pickImage: (bytes) => {
      const mimeType = sniff(bytes);
      if (bytes.length > MAX_AVATAR_BYTES) {
        error = { scope: "avatar", reason: "tooLarge" };
      } else if (mimeType === null) {
        error = { scope: "avatar", reason: "unsupported" };
      } else {
        choice = { kind: "upload", mimeType, data: Buffer.from(bytes).toString("base64") };
        error = null;
      }
      publish();
    },
    useInitials: () => {
      // An account with no image of its own is already on its initial.
      choice = snapshot.avatarRevision === null ? { kind: "unchanged" } : { kind: "initials" };
      error = null;
      publish();
    },
    setError: (next) => {
      error = next;
      publish();
    },
  };
}

function sniff(bytes: Uint8Array): string | null {
  return IMAGE_SIGNATURES.find((signature) => signature.matches(bytes))?.mimeType ?? null;
}

/** The part of the host client a save talks to. Both default to the signed-in account. */
export interface ProfileHost {
  updateAccessAccount(input: { label: string }): Promise<unknown>;
  setAccessAccountAvatar(input: { source: AccessAvatarSource }): Promise<unknown>;
}

export class ProfileSaveError extends Error {
  constructor(
    readonly scope: "name" | "avatar",
    cause: unknown,
  ) {
    super(messageOf(cause));
    this.name = "ProfileSaveError";
  }
}

async function step<T>(scope: ProfileSaveError["scope"], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new ProfileSaveError(scope, error);
  }
}

/**
 * Sends what changed, name first. Both calls take the same inputs on a retry, so a failure between
 * them is safe to submit again.
 */
export async function saveProfile(host: ProfileHost, submission: ProfileSubmission): Promise<void> {
  const { label, avatar } = submission;
  if (label !== null) {
    await step("name", () => host.updateAccessAccount({ label }));
  }
  if (avatar !== null) {
    await step("avatar", () => host.setAccessAccountAvatar({ source: avatar }));
  }
}
