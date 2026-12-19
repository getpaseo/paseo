import { Buffer } from "buffer";
import { AccessAvatarSourceSchema, type AccessAvatarSource } from "@getpaseo/protocol/access";
import { messageOf } from "@/utils/message-of";

/** Mirrors the host's `AccessAccountUpdateRequestSchema`. */
export const MAX_NAME_LENGTH = 128;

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
  /** A picked file the host would refuse for its size, caught before anything is sent. */
  | { scope: "avatar"; reason: "tooLarge" }
  /** What the host or the device said when a pick or a save failed. */
  | { scope: "name" | "avatar"; message: string };

/** A file the user picked. The host decides whether it is an image it accepts. */
export interface PickedImage {
  mimeType: string;
  readBytes(): Promise<Uint8Array>;
}

/** The part of the host client a save talks to. Both default to the signed-in account. */
export interface ProfileHost {
  updateAccessAccount(input: { label: string }): Promise<unknown>;
  setAccessAccountAvatar(input: { source: AccessAvatarSource }): Promise<unknown>;
}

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
  /** Opens the picker and takes its file. A cancelled pick changes nothing. */
  chooseImage(pick: () => Promise<PickedImage | null>): Promise<void>;
  useInitials(): void;
  /**
   * Sends what changed, name first. The name counts as saved once the host took it, so a retry
   * after a refused image compares against it and not against the name the form opened with.
   */
  save(host: ProfileHost): Promise<void>;
  setError(error: ProfileFormError | null): void;
}

type AvatarChoice =
  | { kind: "unchanged" }
  | { kind: "initials" }
  | { kind: "upload"; mimeType: string; data: string };

export function openEditProfileForm(snapshot: EditProfileSnapshot): EditProfileForm {
  let name = snapshot.label;
  let savedLabel = snapshot.label;
  let choice: AvatarChoice = { kind: "unchanged" };
  let error: ProfileFormError | null = null;
  const listeners = new Set<() => void>();

  function deriveSubmission(): ProfileSubmission {
    const trimmed = name.trim();
    const validName = trimmed.length > 0 && trimmed.length <= MAX_NAME_LENGTH;
    return {
      label: validName && trimmed !== savedLabel ? trimmed : null,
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

  function takeImage(mimeType: string, bytes: Uint8Array): void {
    const data = Buffer.from(bytes).toString("base64");
    if (!AccessAvatarSourceSchema.safeParse({ type: "upload", data }).success) {
      error = { scope: "avatar", reason: "tooLarge" };
      return;
    }
    choice = { kind: "upload", mimeType, data };
    error = null;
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
    chooseImage: async (pick) => {
      try {
        const file = await pick();
        if (file) takeImage(file.mimeType, await file.readBytes());
      } catch (cause) {
        error = { scope: "avatar", message: messageOf(cause) };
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
    save: async (host) => {
      const { label, avatar } = state.submission;
      if (label !== null) {
        await step("name", () => host.updateAccessAccount({ label }));
        savedLabel = label;
        publish();
      }
      if (avatar !== null) {
        await step("avatar", () => host.setAccessAccountAvatar({ source: avatar }));
      }
    },
  };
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
