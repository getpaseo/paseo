import { Buffer } from "buffer";
import {
  AccessAccountUpdateRequestSchema,
  AccessAvatarSourceSchema,
  type AccessAvatarSource,
} from "@getpaseo/protocol/access";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import { toErrorMessage } from "@/utils/error-messages";

/** The host's own rules for a name: trimmed, not blank, not too long. */
const nameSchema = AccessAccountUpdateRequestSchema.shape.label.unwrap();
export const MAX_NAME_LENGTH = nameSchema.maxLength ?? undefined;

export interface EditProfileSnapshot {
  label: string;
  /** Null when the account has no image of its own. */
  avatarRevision: string | null;
  /** The image on screen today, if it has loaded. */
  currentAvatarUri: string | null;
}

/** What one save has to send. A null field is a field the user left alone. */
interface ProfileSubmission {
  label: string | null;
  avatar: AccessAvatarSource | null;
}

export type ProfileFormError =
  /** A picked file the host would refuse for its size, caught before anything is sent. */
  | { scope: "avatar"; reason: "tooLarge" }
  /** The host connection dropped mid-save, so the outcome is uncertain. */
  | { scope: "submit"; reason: "connectionLost" }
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
}

export interface EditProfileForm {
  getState(): EditProfileFormState;
  subscribe(listener: () => void): () => void;
  setName(name: string): void;
  /** Opens the picker and takes its file. A cancelled pick changes nothing. */
  chooseImage(pick: () => Promise<PickedImage | null>): Promise<void>;
  useInitials(): void;
  /**
   * Sends what changed, name first, and says whether the host took all of it. A refusal is
   * published as the error of the field it concerns. The name counts as saved once the host took
   * it, so a retry after a refused image compares against it and not against the opening name.
   */
  save(host: ProfileHost): Promise<boolean>;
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
    const parsed = nameSchema.safeParse(name);
    return {
      label: parsed.success && parsed.data !== savedLabel ? parsed.data : null,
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
      canSubmit:
        nameSchema.safeParse(name).success &&
        (submission.label !== null || submission.avatar !== null),
      error,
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

  /** Runs one write, and publishes the host's refusal under the field it concerns. */
  async function send(scope: "name" | "avatar", write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (cause) {
      error = isDaemonConnectionLostError(cause)
        ? { scope: "submit", reason: "connectionLost" }
        : { scope, message: toErrorMessage(cause) };
      publish();
      return false;
    }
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
        error = { scope: "avatar", message: toErrorMessage(cause) };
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
      if (!state.canSubmit) return false;
      const { label, avatar } = deriveSubmission();
      error = null;
      publish();
      if (label !== null) {
        if (!(await send("name", () => host.updateAccessAccount({ label })))) return false;
        savedLabel = label;
        publish();
      }
      if (avatar !== null) {
        return send("avatar", () => host.setAccessAccountAvatar({ source: avatar }));
      }
      return true;
    },
  };
}
