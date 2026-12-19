import { describe, expect, it } from "vitest";
import {
  MAX_AVATAR_BYTES,
  MAX_NAME_LENGTH,
  openEditProfileForm,
  saveProfile,
  type EditProfileSnapshot,
  type ProfileHost,
} from "./edit-profile-form";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1]);
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const ICO = Uint8Array.from([0, 0, 1, 0, 1, 0, 16, 16]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

const mo: EditProfileSnapshot = { label: "Mo", avatarRevision: null, currentAvatarUri: null };
const moWithImage: EditProfileSnapshot = {
  label: "Mo",
  avatarRevision: "custom:1",
  currentAvatarUri: "data:image/png;base64,AAAA",
};

function open(snapshot = mo) {
  return openEditProfileForm(snapshot);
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
  it.each([
    ["PNG", PNG, "image/png"],
    ["JPEG", JPEG, "image/jpeg"],
    ["GIF", GIF, "image/gif"],
    ["WebP", WEBP, "image/webp"],
    ["ICO", ICO, "image/x-icon"],
  ])("accepts a %s and previews it", (_name, bytes, mimeType) => {
    const form = open();
    form.pickImage(bytes);

    const state = form.getState();
    expect(state.error).toBeNull();
    expect(state.canSubmit).toBe(true);
    expect(state.previewUri).toBe(
      `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    );
    expect(state.submission.avatar).toEqual({
      type: "upload",
      data: Buffer.from(bytes).toString("base64"),
    });
  });

  it("refuses an SVG", () => {
    const form = open();
    form.pickImage(SVG);

    expect(form.getState().error).toEqual({ scope: "avatar", reason: "unsupported" });
    expect(form.getState().canSubmit).toBe(false);
  });

  it("refuses an image over 512 KB", () => {
    const form = open();
    form.pickImage(Uint8Array.from([...PNG, ...new Uint8Array(MAX_AVATAR_BYTES)]));

    expect(form.getState().error).toEqual({ scope: "avatar", reason: "tooLarge" });
    expect(form.getState().submission.avatar).toBeNull();
  });

  it("keeps the earlier choice when a later pick is refused", () => {
    const form = open();
    form.pickImage(PNG);
    form.pickImage(SVG);

    expect(form.getState().submission.avatar).toEqual({
      type: "upload",
      data: Buffer.from(PNG).toString("base64"),
    });
  });

  it("clears the refusal once the user changes anything", () => {
    const form = open();
    form.pickImage(SVG);
    form.setName("Moe");

    expect(form.getState().error).toBeNull();
  });
});

describe("using initials", () => {
  it("is offered only while an image is set or picked", () => {
    const form = open();
    expect(form.getState().canUseInitials).toBe(false);

    form.pickImage(PNG);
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

  it("is a no-op when the account never had an image", () => {
    const form = open();
    form.pickImage(PNG);
    form.useInitials();

    expect(form.getState().submission.avatar).toBeNull();
    expect(form.getState().canSubmit).toBe(false);
  });

  it("goes back to the current image when a pick is chosen over it", () => {
    const form = open(moWithImage);
    form.useInitials();
    form.pickImage(PNG);

    expect(form.getState().submission.avatar?.type).toBe("upload");
  });
});

describe("saving", () => {
  function createFakeHost(failures: { update?: Error; avatar?: Error } = {}) {
    const calls: string[] = [];
    const host: ProfileHost = {
      updateAccessAccount: async (input) => {
        calls.push(`update:${input.label}`);
        if (failures.update) throw failures.update;
        return undefined;
      },
      setAccessAccountAvatar: async (input) => {
        calls.push(`avatar:${input.source.type}`);
        if (failures.avatar) throw failures.avatar;
        return undefined;
      },
    };
    return { host, calls };
  }

  it("sends only what changed", async () => {
    const renamed = createFakeHost();
    await saveProfile(renamed.host, { label: "Moe", avatar: null });
    expect(renamed.calls).toEqual(["update:Moe"]);

    const reset = createFakeHost();
    await saveProfile(reset.host, { label: null, avatar: { type: "default" } });
    expect(reset.calls).toEqual(["avatar:default"]);
  });

  it("saves the name before the image", async () => {
    const both = createFakeHost();
    await saveProfile(both.host, { label: "Moe", avatar: { type: "upload", data: "QUJD" } });

    expect(both.calls).toEqual(["update:Moe", "avatar:upload"]);
  });

  it("says which field the host refused", async () => {
    const avatar = createFakeHost({ avatar: new Error("Avatar must be a square image") });

    await expect(
      saveProfile(avatar.host, { label: "Moe", avatar: { type: "upload", data: "QUJD" } }),
    ).rejects.toMatchObject({ scope: "avatar", message: "Avatar must be a square image" });

    const name = createFakeHost({ update: new Error("Name taken") });
    await expect(saveProfile(name.host, { label: "Moe", avatar: null })).rejects.toMatchObject({
      scope: "name",
      message: "Name taken",
    });
  });
});
