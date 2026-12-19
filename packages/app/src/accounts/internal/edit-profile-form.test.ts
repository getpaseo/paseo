import { describe, expect, it } from "vitest";
import {
  MAX_NAME_LENGTH,
  openEditProfileForm,
  type EditProfileForm,
  type EditProfileSnapshot,
  type ProfileHost,
} from "./edit-profile-form";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
/** Just inside and just outside what the host takes: 512 KiB of image, and a clearly larger file. */
const FILE_AT_LIMIT = new Uint8Array(512 * 1024);
const FILE_OVER_LIMIT = new Uint8Array(600_000);

const mo: EditProfileSnapshot = { label: "Mo", avatarRevision: null, currentAvatarUri: null };
const moWithImage: EditProfileSnapshot = {
  label: "Mo",
  avatarRevision: "custom:1",
  currentAvatarUri: "data:image/png;base64,AAAA",
};

function open(snapshot = mo) {
  return openEditProfileForm(snapshot);
}

function pick(form: EditProfileForm, bytes: Uint8Array, mimeType = "image/png") {
  return form.chooseImage(async () => ({ mimeType, readBytes: async () => bytes }));
}

describe("the name", () => {
  it("starts from the account's name with nothing to save", () => {
    const state = open().getState();

    expect(state.name).toBe("Mo");
    expect(state.canSubmit).toBe(false);
    expect(state.submission).toEqual({ label: null, avatar: null });
  });

  it("saves a trimmed new name", () => {
    const form = open();
    form.setName("  Moe  ");

    expect(form.getState().canSubmit).toBe(true);
    expect(form.getState().submission).toEqual({ label: "Moe", avatar: null });
  });

  it("has nothing to save once the name is back to what it was", () => {
    const form = open();
    form.setName("Moe");
    form.setName(" Mo ");

    expect(form.getState().canSubmit).toBe(false);
  });

  it.each([
    ["blank", "   "],
    ["too long", "x".repeat(MAX_NAME_LENGTH + 1)],
  ])("cannot save a %s name", (_case, name) => {
    const form = open();
    form.setName(name);

    expect(form.getState().canSubmit).toBe(false);
    expect(form.getState().submission.label).toBeNull();
  });
});

describe("picking an image", () => {
  it("previews the picked image and has it to save", async () => {
    const form = open();
    await pick(form, PNG, "image/png");

    const state = form.getState();
    const data = Buffer.from(PNG).toString("base64");
    expect(state.error).toBeNull();
    expect(state.canSubmit).toBe(true);
    expect(state.previewUri).toBe(`data:image/png;base64,${data}`);
    expect(state.submission.avatar).toEqual({ type: "upload", data });
  });

  it("takes an image right at the host's limit", async () => {
    const form = open();
    await pick(form, FILE_AT_LIMIT);

    expect(form.getState().error).toBeNull();
    expect(form.getState().submission.avatar?.type).toBe("upload");
  });

  it("refuses an image over the host's limit before sending it", async () => {
    const form = open();
    await pick(form, FILE_OVER_LIMIT);

    expect(form.getState().error).toEqual({ scope: "avatar", reason: "tooLarge" });
    expect(form.getState().submission.avatar).toBeNull();
  });

  it("keeps the earlier choice when a later pick is refused", async () => {
    const form = open();
    await pick(form, PNG);
    await pick(form, FILE_OVER_LIMIT);

    expect(form.getState().submission.avatar).toEqual({
      type: "upload",
      data: Buffer.from(PNG).toString("base64"),
    });
  });

  it("changes nothing when the user cancels the picker", async () => {
    const form = open();
    await form.chooseImage(async () => null);

    expect(form.getState().error).toBeNull();
    expect(form.getState().canSubmit).toBe(false);
  });

  it("says so when the picker fails", async () => {
    const form = open();
    await form.chooseImage(async () => {
      throw new Error("Picker unavailable");
    });

    expect(form.getState().error).toEqual({ scope: "avatar", message: "Picker unavailable" });
  });

  it("says so when the file cannot be read", async () => {
    const form = open();
    await form.chooseImage(async () => ({
      mimeType: "image/png",
      readBytes: async () => {
        throw new Error("File is too large to read");
      },
    }));

    expect(form.getState().error).toEqual({
      scope: "avatar",
      message: "File is too large to read",
    });
  });

  it("clears the refusal once the user changes anything", async () => {
    const form = open();
    await pick(form, FILE_OVER_LIMIT);
    form.setName("Moe");

    expect(form.getState().error).toBeNull();
  });
});

describe("using initials", () => {
  it("is offered only while an image is set or picked", async () => {
    const form = open();
    expect(form.getState().canUseInitials).toBe(false);

    await pick(form, PNG);
    expect(form.getState().canUseInitials).toBe(true);

    expect(open(moWithImage).getState().canUseInitials).toBe(true);
  });

  it("drops the host's image on save", () => {
    const form = open(moWithImage);
    form.useInitials();

    const state = form.getState();
    expect(state.previewUri).toBeNull();
    expect(state.canUseInitials).toBe(false);
    expect(state.submission.avatar).toEqual({ type: "default" });
  });

  it("is a no-op when the account never had an image", async () => {
    const form = open();
    await pick(form, PNG);
    form.useInitials();

    expect(form.getState().submission.avatar).toBeNull();
    expect(form.getState().canSubmit).toBe(false);
  });

  it("is replaced by an image picked afterwards", async () => {
    const form = open(moWithImage);
    form.useInitials();
    await pick(form, PNG);

    expect(form.getState().previewUri).toBe(
      `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
    );
    expect(form.getState().submission.avatar?.type).toBe("upload");
  });
});

describe("saving", () => {
  function createFakeHost(failures: { update?: Error; avatar?: Error } = {}) {
    const calls: string[] = [];
    let releaseRename: () => void = () => {};
    const renameHeld = new Promise<void>((resolve) => {
      releaseRename = resolve;
    });
    const host: ProfileHost = {
      updateAccessAccount: async (input) => {
        calls.push(`update:${input.label}`);
        await renameHeld;
        if (failures.update) throw failures.update;
        return undefined;
      },
      setAccessAccountAvatar: async (input) => {
        calls.push(`avatar:${input.source.type}`);
        if (failures.avatar) throw failures.avatar;
        return undefined;
      },
    };
    return { host, calls, releaseRename };
  }

  it("sends only what changed", async () => {
    const renamed = createFakeHost();
    const renameForm = open();
    renameForm.setName("Moe");
    const renaming = renameForm.save(renamed.host);
    renamed.releaseRename();
    await renaming;
    expect(renamed.calls).toEqual(["update:Moe"]);

    const reset = createFakeHost();
    const resetForm = open(moWithImage);
    resetForm.useInitials();
    await resetForm.save(reset.host);
    expect(reset.calls).toEqual(["avatar:default"]);
  });

  it("holds the image until the name is saved", async () => {
    const both = createFakeHost();
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);

    const saving = form.save(both.host);
    await Promise.resolve();
    expect(both.calls).toEqual(["update:Moe"]);

    both.releaseRename();
    await saving;
    expect(both.calls).toEqual(["update:Moe", "avatar:upload"]);
  });

  it("leaves the image alone when the name is refused", async () => {
    const refused = createFakeHost({ update: new Error("Name taken") });
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);

    const saving = form.save(refused.host);
    refused.releaseRename();

    await expect(saving).rejects.toMatchObject({ scope: "name", message: "Name taken" });
    expect(refused.calls).toEqual(["update:Moe"]);
  });

  it("says the image was refused when the host refuses it", async () => {
    const avatar = createFakeHost({ avatar: new Error("Avatar must be a square image") });
    const form = open();
    await pick(form, PNG);

    await expect(form.save(avatar.host)).rejects.toMatchObject({
      scope: "avatar",
      message: "Avatar must be a square image",
    });
  });

  it("does not send the name twice when only the image is retried", async () => {
    const first = createFakeHost({ avatar: new Error("Avatar must be a square image") });
    first.releaseRename();
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);
    await expect(form.save(first.host)).rejects.toMatchObject({ scope: "avatar" });

    const retry = createFakeHost();
    await form.save(retry.host);

    expect(retry.calls).toEqual(["avatar:upload"]);
  });

  it("sends a name changed back after the host took the first one", async () => {
    const first = createFakeHost({ avatar: new Error("Avatar must be a square image") });
    first.releaseRename();
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);
    await expect(form.save(first.host)).rejects.toMatchObject({ scope: "avatar" });

    form.setName("Mo");
    expect(form.getState().submission.label).toBe("Mo");

    const retry = createFakeHost();
    retry.releaseRename();
    await form.save(retry.host);
    expect(retry.calls).toEqual(["update:Mo", "avatar:upload"]);
  });
});
