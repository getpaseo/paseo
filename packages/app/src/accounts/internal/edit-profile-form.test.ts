import { describe, expect, it } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  openEditProfileForm,
  type EditProfileForm,
  type EditProfileSnapshot,
  type ProfileHost,
} from "./edit-profile-form";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_BASE64 = Buffer.from(PNG).toString("base64");
/**
 * The protocol caps an upload at 720,000 base64 characters, which is 540,000 bytes. The host
 * enforces its own 512 KiB cap on the decoded image, so the form lets files up to the protocol's
 * cap through and the host answers the ones in between.
 */
const FILE_AT_PROTOCOL_LIMIT = new Uint8Array(540_000);
const FILE_ONE_BYTE_OVER_PROTOCOL_LIMIT = new Uint8Array(540_001);
const FILE_OVER_HOST_LIMIT = new Uint8Array(512 * 1024 + 1);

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

/**
 * A host that records what it was sent. The rename can be held until the test releases it, and
 * either write can be made to refuse.
 */
function createFakeHost(
  options: { holdRename?: boolean; refuse?: { name?: string; avatar?: string } } = {},
) {
  const sent: string[] = [];
  let renameStarted: () => void = () => {};
  const renameStartedSignal = new Promise<void>((resolve) => {
    renameStarted = resolve;
  });
  let releaseRename: () => void = () => {};
  const renameHeld = options.holdRename
    ? new Promise<void>((resolve) => {
        releaseRename = resolve;
      })
    : Promise.resolve();
  const host: ProfileHost = {
    updateAccessAccount: async ({ label }) => {
      sent.push(`name:${label}`);
      renameStarted();
      await renameHeld;
      if (options.refuse?.name) throw new Error(options.refuse.name);
      return undefined;
    },
    setAccessAccountAvatar: async ({ source }) => {
      sent.push(source.type === "upload" ? `avatar:upload:${source.data}` : "avatar:default");
      if (options.refuse?.avatar) throw new Error(options.refuse.avatar);
      return undefined;
    },
  };
  return { host, sent, renameStarted: renameStartedSignal, releaseRename: () => releaseRename() };
}

/** What a save sends for the form as it stands. */
async function sentBySaving(form: EditProfileForm) {
  const fake = createFakeHost();
  await form.save(fake.host);
  return fake.sent;
}

describe("the name", () => {
  it("starts from the account's name with nothing to save", async () => {
    const form = open();

    expect(form.getState().name).toBe("Mo");
    expect(form.getState().canSubmit).toBe(false);
    expect(await sentBySaving(form)).toEqual([]);
  });

  it("saves a trimmed new name", async () => {
    const form = open();
    form.setName("  Moe  ");

    expect(form.getState().canSubmit).toBe(true);
    expect(await sentBySaving(form)).toEqual(["name:Moe"]);
  });

  it("has nothing to save once the name is back to what it was", () => {
    const form = open();
    form.setName("Moe");
    form.setName(" Mo ");

    expect(form.getState().canSubmit).toBe(false);
  });

  it.each([
    ["blank", "   "],
    ["too long", "x".repeat(129)],
  ])("cannot save a %s name", async (_case, name) => {
    const form = open();
    form.setName(name);

    expect(form.getState().canSubmit).toBe(false);
    expect(await sentBySaving(form)).toEqual([]);
  });
});

describe("a name at the host's limit", () => {
  it("is saved as it is", async () => {
    const form = open();
    form.setName("x".repeat(128));

    expect(await sentBySaving(form)).toEqual([`name:${"x".repeat(128)}`]);
  });
});

describe("a picture picked beside a blank name", () => {
  it("cannot be saved until the name is valid", async () => {
    const form = open();
    form.setName("   ");
    await pick(form, PNG);

    expect(form.getState().canSubmit).toBe(false);
    expect(await sentBySaving(form)).toEqual([]);

    form.setName("Moe");
    expect(await sentBySaving(form)).toEqual(["name:Moe", `avatar:upload:${PNG_BASE64}`]);
  });
});

describe("picking an image", () => {
  it("previews the picked image and has it to save", async () => {
    const form = open();
    await pick(form, PNG, "image/png");

    const state = form.getState();
    expect(state.error).toBeNull();
    expect(state.canSubmit).toBe(true);
    expect(state.previewUri).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(await sentBySaving(form)).toEqual([`avatar:upload:${PNG_BASE64}`]);
  });

  it("takes a file whose encoded form is exactly the protocol's limit", async () => {
    const form = open();
    await pick(form, FILE_AT_PROTOCOL_LIMIT);

    expect(form.getState().error).toBeNull();
    expect(form.getState().canSubmit).toBe(true);
  });

  it("leaves a file between the host's own limit and the protocol's to the host", async () => {
    const form = open();
    await pick(form, FILE_OVER_HOST_LIMIT);

    expect(form.getState().error).toBeNull();
    expect(form.getState().canSubmit).toBe(true);
  });

  it("refuses a file one byte past the protocol's limit before sending it", async () => {
    const form = open();
    await pick(form, FILE_ONE_BYTE_OVER_PROTOCOL_LIMIT);

    expect(form.getState().error).toEqual({ scope: "avatar", reason: "tooLarge" });
    expect(form.getState().canSubmit).toBe(false);
    expect(await sentBySaving(form)).toEqual([]);
  });

  it("keeps the earlier choice when a later pick is refused", async () => {
    const form = open();
    await pick(form, PNG);
    await pick(form, FILE_ONE_BYTE_OVER_PROTOCOL_LIMIT);

    expect(await sentBySaving(form)).toEqual([`avatar:upload:${PNG_BASE64}`]);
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
    await pick(form, FILE_ONE_BYTE_OVER_PROTOCOL_LIMIT);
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

  it("drops the host's image on save", async () => {
    const form = open(moWithImage);
    form.useInitials();

    const state = form.getState();
    expect(state.previewUri).toBeNull();
    expect(state.canUseInitials).toBe(false);
    expect(await sentBySaving(form)).toEqual(["avatar:default"]);
  });

  it("is a no-op when the account never had an image", async () => {
    const form = open();
    await pick(form, PNG);
    form.useInitials();

    expect(form.getState().canSubmit).toBe(false);
    expect(await sentBySaving(form)).toEqual([]);
  });

  it("is replaced by an image picked afterwards", async () => {
    const form = open(moWithImage);
    form.useInitials();
    await pick(form, PNG);

    expect(form.getState().previewUri).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(await sentBySaving(form)).toEqual([`avatar:upload:${PNG_BASE64}`]);
  });
});

describe("saving", () => {
  it("sends only the name when only the name changed", async () => {
    const form = open(moWithImage);
    form.setName("Moe");

    expect(await sentBySaving(form)).toEqual(["name:Moe"]);
  });

  it("holds the image until the host took the name", async () => {
    const fake = createFakeHost({ holdRename: true });
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);

    const saving = form.save(fake.host);
    await fake.renameStarted;
    expect(fake.sent).toEqual(["name:Moe"]);

    fake.releaseRename();
    expect(await saving).toBe(true);
    expect(fake.sent).toEqual(["name:Moe", `avatar:upload:${PNG_BASE64}`]);
  });

  it("leaves the image unsent and blames the name when the host refuses it", async () => {
    const fake = createFakeHost({ refuse: { name: "Name taken" } });
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);

    expect(await form.save(fake.host)).toBe(false);

    expect(fake.sent).toEqual(["name:Moe"]);
    expect(form.getState().error).toEqual({ scope: "name", message: "Name taken" });
  });

  it("blames the avatar when the host refuses the image", async () => {
    const fake = createFakeHost({ refuse: { avatar: "Avatar must be a square image" } });
    const form = open();
    await pick(form, PNG);

    expect(await form.save(fake.host)).toBe(false);

    expect(form.getState().error).toEqual({
      scope: "avatar",
      message: "Avatar must be a square image",
    });
  });

  it("clears the refusal when the user tries again", async () => {
    const refused = createFakeHost({ refuse: { avatar: "Avatar must be a square image" } });
    const form = open();
    await pick(form, PNG);
    await form.save(refused.host);

    expect(await form.save(createFakeHost().host)).toBe(true);
    expect(form.getState().error).toBeNull();
  });

  it("does not send the name twice when only the image is retried", async () => {
    const refused = createFakeHost({ refuse: { avatar: "Avatar must be a square image" } });
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);
    await form.save(refused.host);

    expect(await sentBySaving(form)).toEqual([`avatar:upload:${PNG_BASE64}`]);
  });

  it("sends a name changed back after the host took the first one", async () => {
    const refused = createFakeHost({ refuse: { avatar: "Avatar must be a square image" } });
    const form = open();
    form.setName("Moe");
    await pick(form, PNG);
    await form.save(refused.host);

    form.setName("Mo");

    expect(await sentBySaving(form)).toEqual(["name:Mo", `avatar:upload:${PNG_BASE64}`]);
  });

  it("reports a lost connection at submit scope and keeps changes ready to retry", async () => {
    const form = open();
    form.setName("Moe");
    const droppedHost: ProfileHost = {
      updateAccessAccount: async () => {
        throw new DaemonConnectionError("Transport closed (code 0)");
      },
      setAccessAccountAvatar: async () => undefined,
    };

    expect(await form.save(droppedHost)).toBe(false);
    expect(form.getState().error).toEqual({ scope: "submit", reason: "connectionLost" });
    expect(form.getState().canSubmit).toBe(true);
  });
});
