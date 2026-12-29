import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBrowserPermissionPromptTransport,
  createBrowserPermissionService,
  normalizeBrowserPermissionMediaTypes,
  parseBrowserPermissionProfileSlug,
  parseBrowserPermissionReply,
  parseBrowserPermissionRevokeInput,
  type BrowserPermissionDecision,
  type BrowserPermissionPromptRequest,
  type TimerPort,
} from "./browser-permissions-prompt.js";

const DEFAULT_PARTITION = "persist:paseo-browser";
const WORK_PARTITION = "persist:paseo-profile-work";
const HOST_WORK_PARTITION = "persist:paseo-browser-host-0123456789abcdef-profile-work";

const tempDirs: string[] = [];

async function createUserData() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-browser-permissions-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createPrompt(decisions: Array<BrowserPermissionDecision | Error>) {
  const requests: BrowserPermissionPromptRequest[] = [];
  const queue = [...decisions];
  const prompt = async (request: BrowserPermissionPromptRequest) => {
    requests.push(request);
    const next = queue.shift() ?? "block";
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { prompt, requests };
}

class ManualTimerPort implements TimerPort {
  private readonly callbacks = new Map<number, () => void>();
  private nextId = 1;

  setTimeout = (callback: () => void, _delayMs: number) => {
    const id = this.nextId;
    this.nextId += 1;
    this.callbacks.set(id, callback);
    return id;
  };

  clearTimeout = (handle: unknown) => {
    if (typeof handle === "number") {
      this.callbacks.delete(handle);
    }
  };

  get pendingCount() {
    return this.callbacks.size;
  }

  fireAll() {
    const callbacks = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of callbacks) {
      callback();
    }
  }
}

describe("browser permission service", () => {
  it("denies permissions outside the promptable allowlist without prompting", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    for (const permission of [
      "usb",
      "serial",
      "bluetooth",
      "hid",
      "midi",
      "display-capture",
      "geolocation-approximate",
      "clipboard-sanitized-write",
      "pointerLock",
      "unknown",
    ]) {
      await expect(
        service.requestPermission({
          partition: DEFAULT_PARTITION,
          origin: "https://example.com/page",
          permission,
        }),
      ).resolves.toBe(false);
    }
    expect(requests).toEqual([]);
  });

  it("allow-once grants only that request and re-prompts the next time", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-once", "allow-once"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    const input = {
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio", "video"],
    };
    await expect(service.requestPermission(input)).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio", "video"],
      }),
    ).toBe(false);
    await expect(service.requestPermission(input)).resolves.toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      origin: "https://example.com",
      permission: "media",
      partition: DEFAULT_PARTITION,
    });
  });

  it("allow-always persists the grant across a store reload and suppresses later prompts", async () => {
    const userData = await createUserData();
    const first = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt: first.prompt,
    });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/map",
        permission: "geolocation",
      }),
    ).resolves.toBe(true);
    expect(first.requests).toHaveLength(1);

    const second = createPrompt(["block"]);
    const reloaded = createBrowserPermissionService({
      userDataPath: userData,
      prompt: second.prompt,
    });
    await reloaded.ready;

    expect(
      reloaded.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/other/path",
        permission: "geolocation",
      }),
    ).toBe(true);
    await expect(
      reloaded.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/map",
        permission: "geolocation",
      }),
    ).resolves.toBe(true);
    expect(second.requests).toEqual([]);
  });

  it("block and a throwing prompt both deny", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["block", new Error("renderer gone")]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    const input = {
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/",
      permission: "notifications",
    };
    await expect(service.requestPermission(input)).resolves.toBe(false);
    await expect(service.requestPermission(input)).resolves.toBe(false);
    expect(requests).toHaveLength(2);
  });

  it("revokes a single grant and every grant of a profile without touching other profiles", async () => {
    const userData = await createUserData();
    const { prompt } = createPrompt(["allow-always", "allow-always", "allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await service.requestPermission({
      partition: WORK_PARTITION,
      origin: "https://a.example/",
      permission: "media",
      mediaTypes: ["audio"],
    });
    await service.requestPermission({
      partition: HOST_WORK_PARTITION,
      origin: "https://b.example/",
      permission: "geolocation",
    });
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://a.example/",
      permission: "media",
      mediaTypes: ["audio"],
    });

    await expect(
      service.revokeGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://a.example/page",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://a.example",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);

    await expect(service.revokeGrantsForProfile("work")).resolves.toBe(2);
    expect(service.listGrants()).toEqual([]);
  });

  it("keeps grants isolated per partition", async () => {
    const userData = await createUserData();
    const { prompt } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/",
      permission: "clipboard-read",
    });

    expect(
      service.hasGrant({
        partition: WORK_PARTITION,
        origin: "https://example.com",
        permission: "clipboard-read",
      }),
    ).toBe(false);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "clipboard-read",
      }),
    ).toBe(true);
  });

  it("denies invalid partitions and unusable origins without prompting or crashing", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    for (const partition of ["persist:evil", "paseo-browser", "", "persist:paseo-profile-Work"]) {
      await expect(
        service.requestPermission({
          partition,
          origin: "https://example.com/",
          permission: "media",
        }),
      ).resolves.toBe(false);
    }
    for (const origin of ["", "not a url", "null", "data:text/html,hi", "javascript:alert(1)"]) {
      await expect(
        service.requestPermission({
          partition: DEFAULT_PARTITION,
          origin,
          permission: "media",
        }),
      ).resolves.toBe(false);
    }
    expect(requests).toEqual([]);
  });

  it("validates IPC reply and revoke payloads fail-closed", () => {
    expect(parseBrowserPermissionReply({ requestId: "req-1", decision: "allow-always" })).toEqual({
      requestId: "req-1",
      decision: "allow-always",
    });
    expect(
      parseBrowserPermissionReply({ requestId: "req-1", decision: "allow-forever" }),
    ).toBeNull();
    expect(parseBrowserPermissionReply({ requestId: "", decision: "block" })).toBeNull();
    expect(parseBrowserPermissionReply({ requestId: 42, decision: "block" })).toBeNull();
    expect(parseBrowserPermissionReply(null)).toBeNull();
    expect(parseBrowserPermissionReply("allow-once")).toBeNull();

    expect(
      parseBrowserPermissionRevokeInput({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/some/path?query=1",
        permission: "notifications",
      }),
    ).toEqual({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com",
      permission: "notifications",
    });
    expect(
      parseBrowserPermissionRevokeInput({
        partition: "persist:evil",
        origin: "https://example.com",
        permission: "notifications",
      }),
    ).toBeNull();
    expect(
      parseBrowserPermissionRevokeInput({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "usb",
      }),
    ).toBeNull();
    expect(
      parseBrowserPermissionRevokeInput({
        partition: DEFAULT_PARTITION,
        origin: "not a url",
        permission: "notifications",
      }),
    ).toBeNull();
  });

  it("deduplicates concurrent prompts for the same origin and permission", async () => {
    const userData = await createUserData();
    const requests: BrowserPermissionPromptRequest[] = [];
    let resolvePrompt: ((decision: BrowserPermissionDecision) => void) | null = null;
    const prompt = (request: BrowserPermissionPromptRequest) => {
      requests.push(request);
      return new Promise<BrowserPermissionDecision>((resolve) => {
        resolvePrompt = resolve;
      });
    };
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    const input = {
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio"],
    };
    const first = service.requestPermission(input);
    const second = service.requestPermission(input);
    expect(requests).toHaveLength(1);

    resolvePrompt?.("allow-once");
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("serializes prompts per origin so a hostile page cannot prompt-bomb", async () => {
    const userData = await createUserData();
    const requests: BrowserPermissionPromptRequest[] = [];
    const resolvers: Array<(decision: BrowserPermissionDecision) => void> = [];
    const prompt = (request: BrowserPermissionPromptRequest) => {
      requests.push(request);
      return new Promise<BrowserPermissionDecision>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    const first = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/",
      permission: "media",
      mediaTypes: ["audio"],
    });
    const second = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/other",
      permission: "geolocation",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.permission).toBe("media");

    resolvers[0]?.("block");
    await expect(first).resolves.toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.permission).toBe("geolocation");

    resolvers[1]?.("allow-once");
    await expect(second).resolves.toBe(true);
  });

  it("does not let a queued persist resurrect a grant rolled back after the first write fails", async () => {
    const userData = await createUserData();
    // A directory at the grants path makes the first rename fail; the
    // onError hook removes it synchronously before the queued second write
    // runs, so the second write succeeds deterministically.
    const grantsPath = path.join(userData, "browser-permission-grants.json");
    await mkdir(grantsPath);
    let armed = true;
    const requests: BrowserPermissionPromptRequest[] = [];
    const resolvers: Array<(decision: BrowserPermissionDecision) => void> = [];
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt: (request) => {
        requests.push(request);
        return new Promise<BrowserPermissionDecision>((resolve) => {
          resolvers.push(resolve);
        });
      },
      onError: (error) => {
        if (armed && error.kind === "persist-failed") {
          armed = false;
          rmSync(grantsPath, { recursive: true, force: true });
        }
      },
    });
    await service.ready;

    const first = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://a.example/",
      permission: "media",
      mediaTypes: ["audio"],
    });
    const second = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://b.example/",
      permission: "geolocation",
    });
    expect(requests).toHaveLength(2);
    resolvers[0]?.("allow-always");
    resolvers[1]?.("allow-always");

    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://a.example",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://b.example",
        permission: "geolocation",
      }),
    ).toBe(true);

    const onDisk = JSON.parse(await readFile(grantsPath, "utf8")) as {
      grants: Array<{ origin: string; permission: string }>;
    };
    expect(onDisk.grants).toEqual([
      { partition: DEFAULT_PARTITION, origin: "https://b.example", permission: "geolocation" },
    ]);
  });

  it("does not let a queued persist erase a revocation rolled back after the first write fails", async () => {
    const userData = await createUserData();
    let armed = false;
    const grantsPath = path.join(userData, "browser-permission-grants.json");
    const { prompt } = createPrompt(["allow-always", "allow-always"]);
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt,
      onError: (error) => {
        if (armed && error.kind === "persist-failed") {
          armed = false;
          rmSync(grantsPath, { recursive: true, force: true });
        }
      },
    });
    await service.ready;
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://a.example/",
      permission: "media",
      mediaTypes: ["audio"],
    });
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://b.example/",
      permission: "geolocation",
    });

    await rm(grantsPath);
    await mkdir(grantsPath);
    armed = true;
    const firstRevoke = service.revokeGrant({
      partition: DEFAULT_PARTITION,
      origin: "https://a.example",
      permission: "media",
      mediaTypes: ["audio"],
    });
    const secondRevoke = service.revokeGrant({
      partition: DEFAULT_PARTITION,
      origin: "https://b.example",
      permission: "geolocation",
    });

    await expect(firstRevoke).resolves.toBe(false);
    await expect(secondRevoke).resolves.toBe(true);

    const onDisk = JSON.parse(await readFile(grantsPath, "utf8")) as {
      grants: Array<{ origin: string; permission: string }>;
    };
    expect(onDisk.grants).toEqual([
      {
        partition: DEFAULT_PARTITION,
        origin: "https://a.example",
        permission: "media",
        mediaTypes: ["audio"],
      },
    ]);
  });

  it("a media grant does not cover a different permission such as geolocation", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "block"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "geolocation",
      }),
    ).toBe(false);
    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/map",
        permission: "geolocation",
      }),
    ).resolves.toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ permission: "geolocation", origin: "https://example.com" });
  });

  it("(a) an audio-only grant does not cover a video-only request", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "block"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).resolves.toBe(true);
    expect(requests[0]).toMatchObject({ permission: "media", mediaTypes: ["audio"] });
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["video"],
      }),
    ).toBe(false);
    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["video"],
      }),
    ).resolves.toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ permission: "media", mediaTypes: ["video"] });
  });

  it("(b) an audio+video grant covers audio-only and video-only requests", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["audio", "video"],
      }),
    ).resolves.toBe(true);
    for (const mediaTypes of [["audio"], ["video"], ["audio", "video"]]) {
      expect(
        service.hasGrant({
          partition: DEFAULT_PARTITION,
          origin: "https://example.com",
          permission: "media",
          mediaTypes,
        }),
      ).toBe(true);
      await expect(
        service.requestPermission({
          partition: DEFAULT_PARTITION,
          origin: "https://example.com/meet",
          permission: "media",
          mediaTypes,
        }),
      ).resolves.toBe(true);
    }
    expect(requests).toHaveLength(1);
  });

  it("(c) a video-only grant does not cover an audio+video request", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "block"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["video"],
      }),
    ).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio", "video"],
      }),
    ).toBe(false);
    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["audio", "video"],
      }),
    ).resolves.toBe(false);
    expect(requests).toHaveLength(2);
  });

  it("(d) a screen grant is separate from microphone/camera grants in both directions", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "allow-always", "allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio", "video"],
    });
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(false);
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["screen"],
    });
    expect(requests[1]).toMatchObject({ permission: "media", mediaTypes: ["screen"] });

    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://caster.example/",
      permission: "media",
      mediaTypes: ["screen"],
    });
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://caster.example",
        permission: "media",
        mediaTypes: ["audio", "video"],
      }),
    ).toBe(false);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://caster.example",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(requests).toHaveLength(3);
  });

  it("(e) persist and reload keep media sub-types, and (f) legacy media grants load as audio+video without screen", async () => {
    const userData = await createUserData();
    const first = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt: first.prompt,
    });
    await service.ready;
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio"],
    });

    const onDisk = JSON.parse(
      await readFile(path.join(userData, "browser-permission-grants.json"), "utf8"),
    ) as { grants: Array<{ permission: string; mediaTypes?: string[] }> };
    expect(onDisk.grants).toEqual([
      {
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio"],
      },
    ]);

    const reloaded = createBrowserPermissionService({
      userDataPath: userData,
      prompt: createPrompt(["block"]).prompt,
    });
    await reloaded.ready;
    expect(
      reloaded.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      reloaded.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["video"],
      }),
    ).toBe(false);

    // Legacy v1 grant without mediaTypes (what the old microphoneAndCamera
    // prompt persisted): migrates to audio+video, never screen.
    const legacyDir = await createUserData();
    await writeFile(
      path.join(legacyDir, "browser-permission-grants.json"),
      `${JSON.stringify({
        version: 1,
        grants: [
          { partition: DEFAULT_PARTITION, origin: "https://legacy.example", permission: "media" },
        ],
      })}\n`,
      "utf8",
    );
    const legacy = createBrowserPermissionService({
      userDataPath: legacyDir,
      prompt: createPrompt(["block"]).prompt,
    });
    await legacy.ready;
    for (const mediaTypes of [["audio"], ["video"]]) {
      expect(
        legacy.hasGrant({
          partition: DEFAULT_PARTITION,
          origin: "https://legacy.example",
          permission: "media",
          mediaTypes,
        }),
      ).toBe(true);
    }
    expect(
      legacy.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(false);
    expect(legacy.listGrants()).toEqual([
      {
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
        mediaTypes: ["audio", "video"],
        profileSlug: "default",
      },
    ]);
  });

  it("fails closed on media checks without sub-types while existing grants stay valid for typed checks", async () => {
    const userData = await createUserData();
    const { prompt } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio", "video"],
    });

    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
      }),
    ).toBe(false);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["something-else"],
      }),
    ).toBe(false);
  });

  it("(g) concurrent audio-only and video-only requests do not share a prompt decision", async () => {
    const userData = await createUserData();
    const requests: BrowserPermissionPromptRequest[] = [];
    const resolvers: Array<(decision: BrowserPermissionDecision) => void> = [];
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt: (request) => {
        requests.push(request);
        return new Promise<BrowserPermissionDecision>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    await service.ready;

    const audio = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio"],
    });
    const video = service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["video"],
    });
    // Serialized per origin, but the video request gets its own prompt.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.mediaTypes).toEqual(["audio"]);

    resolvers[0]?.("allow-once");
    await expect(audio).resolves.toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.mediaTypes).toEqual(["video"]);

    resolvers[1]?.("block");
    await expect(video).resolves.toBe(false);
  });

  it("maps a window capture request to the screen sub-type", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/cast",
        permission: "media",
        mediaTypes: ["window"],
      }),
    ).resolves.toBe(true);
    expect(requests[0]?.mediaTypes).toEqual(["screen"]);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(true);
  });

  it("parses a media revoke payload with its sub-types", () => {
    expect(
      parseBrowserPermissionRevokeInput({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com/meet",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toEqual({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com",
      permission: "media",
      mediaTypes: ["audio"],
    });
  });

  it("MINOR-A: a failed persist of an untyped allow-always keeps a pre-existing legacy grant", async () => {
    const userData = await createUserData();
    const grantsPath = path.join(userData, "browser-permission-grants.json");
    await writeFile(
      grantsPath,
      `${JSON.stringify({
        version: 1,
        grants: [
          { partition: DEFAULT_PARTITION, origin: "https://legacy.example", permission: "media" },
        ],
      })}\n`,
      "utf8",
    );
    const { prompt, requests } = createPrompt(["allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    // A directory at the grants path makes the persist rename fail.
    await rm(grantsPath);
    await mkdir(grantsPath);

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
      }),
    ).resolves.toBe(false);
    expect(requests).toHaveLength(1);

    // The pre-existing legacy (audio+video) grant must survive in memory even
    // though this request's persist failed and answered false.
    for (const mediaTypes of [["audio"], ["video"]]) {
      expect(
        service.hasGrant({
          partition: DEFAULT_PARTITION,
          origin: "https://legacy.example",
          permission: "media",
          mediaTypes,
        }),
      ).toBe(true);
    }
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(false);
  });

  it("MINOR-B1: untyped and unknown media requests prompt combined and persist audio+video", async () => {
    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://a.example/",
        permission: "media",
      }),
    ).resolves.toBe(true);
    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://b.example/",
        permission: "media",
        mediaTypes: ["hologram"],
      }),
    ).resolves.toBe(true);

    // No recognized sub-types reach the prompt: the pane falls back to the
    // legacy combined label, and allow-always persists that exact set.
    expect(requests[0]?.mediaTypes).toEqual([]);
    expect(requests[1]?.mediaTypes).toEqual([]);
    expect(service.listGrants()).toEqual([
      {
        partition: DEFAULT_PARTITION,
        origin: "https://a.example",
        permission: "media",
        mediaTypes: ["audio", "video"],
        profileSlug: "default",
      },
      {
        partition: DEFAULT_PARTITION,
        origin: "https://b.example",
        permission: "media",
        mediaTypes: ["audio", "video"],
        profileSlug: "default",
      },
    ]);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://a.example",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(false);
  });

  it("MINOR-B2: revoking a legacy media grant without mediaTypes removes the legacy set", async () => {
    const userData = await createUserData();
    await writeFile(
      path.join(userData, "browser-permission-grants.json"),
      `${JSON.stringify({
        version: 1,
        grants: [
          { partition: DEFAULT_PARTITION, origin: "https://legacy.example", permission: "media" },
        ],
      })}\n`,
      "utf8",
    );
    const service = createBrowserPermissionService({
      userDataPath: userData,
      prompt: createPrompt([]).prompt,
    });
    await service.ready;

    await expect(
      service.revokeGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
      }),
    ).resolves.toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://legacy.example",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(service.listGrants()).toEqual([]);
  });

  it("MINOR-B3: revoking {audio} preserves the {audio,video} grant for the same origin", async () => {
    const userData = await createUserData();
    const { prompt } = createPrompt(["allow-always", "allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio"],
    });
    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio", "video"],
    });

    await expect(
      service.revokeGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).resolves.toBe(true);

    expect(service.listGrants()).toEqual([
      {
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio", "video"],
        profileSlug: "default",
      },
    ]);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["video"],
      }),
    ).toBe(true);
  });

  it("MINOR-B4: a mixed valid+unknown token list normalizes to null (check fails closed, request prompts legacy)", async () => {
    expect(normalizeBrowserPermissionMediaTypes(["audio", "hologram"])).toBeNull();
    expect(normalizeBrowserPermissionMediaTypes(["audio"])).toEqual(["audio"]);
    expect(normalizeBrowserPermissionMediaTypes(["window"])).toEqual(["screen"]);

    const userData = await createUserData();
    const { prompt, requests } = createPrompt(["allow-always", "allow-always"]);
    const service = createBrowserPermissionService({ userDataPath: userData, prompt });
    await service.ready;

    await service.requestPermission({
      partition: DEFAULT_PARTITION,
      origin: "https://example.com/meet",
      permission: "media",
      mediaTypes: ["audio", "video"],
    });
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: ["audio", "hologram"],
      }),
    ).toBe(false);

    await expect(
      service.requestPermission({
        partition: DEFAULT_PARTITION,
        origin: "https://other.example/",
        permission: "media",
        mediaTypes: ["audio", "hologram"],
      }),
    ).resolves.toBe(true);
    expect(requests[1]?.mediaTypes).toEqual([]);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://other.example",
        permission: "media",
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      service.hasGrant({
        partition: DEFAULT_PARTITION,
        origin: "https://other.example",
        permission: "media",
        mediaTypes: ["screen"],
      }),
    ).toBe(false);
  });

  it("parses profile slugs from a string or { slug } payload and rejects invalid or reserved slugs", () => {
    expect(parseBrowserPermissionProfileSlug("default")).toBe("default");
    expect(parseBrowserPermissionProfileSlug("work")).toBe("work");
    expect(parseBrowserPermissionProfileSlug({ slug: "work" })).toBe("work");
    expect(parseBrowserPermissionProfileSlug({ slug: "default" })).toBe("default");
    expect(parseBrowserPermissionProfileSlug("a".repeat(48))).toBe("a".repeat(48));

    for (const invalid of [
      "",
      "Work",
      "-work",
      "work-",
      "work_profile",
      "work profile",
      "persist:paseo-profile-work",
      "a".repeat(49),
      42,
      null,
      undefined,
      {},
      [],
      { slug: 42 },
      { slug: "" },
      { slug: "Work" },
      { other: "work" },
    ]) {
      expect(parseBrowserPermissionProfileSlug(invalid)).toBeNull();
    }
  });
});

describe("browser permission prompt transport", () => {
  it("delivers the prompt to the owning host and only accepts its reply", async () => {
    const sent: Array<{ hostWebContentsId: number; request: BrowserPermissionPromptRequest }> = [];
    const timers = new ManualTimerPort();
    const transport = createBrowserPermissionPromptTransport({
      sendPrompt: (hostWebContentsId, request) => {
        sent.push({ hostWebContentsId, request });
      },
      timers,
    });

    const answered = transport.ask({
      requestId: "req-1",
      partition: DEFAULT_PARTITION,
      browserId: "browser-1",
      hostWebContentsId: 42,
      origin: "https://example.com",
      permission: "media",
      mediaTypes: ["audio", "video"],
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ hostWebContentsId: 42 });
    expect(transport.resolveReply({ requestId: "req-1", decision: "allow-once" }, 7)).toBe(false);
    expect(transport.resolveReply({ requestId: "req-1", decision: "allow-once" }, 42)).toBe(true);
    await expect(answered).resolves.toBe("allow-once");
    expect(timers.pendingCount).toBe(0);
  });

  it("times out as block and ignores a late reply", async () => {
    const timers = new ManualTimerPort();
    const transport = createBrowserPermissionPromptTransport({
      sendPrompt: () => undefined,
      timers,
    });

    const answered = transport.ask({
      requestId: "req-2",
      partition: DEFAULT_PARTITION,
      browserId: "browser-1",
      hostWebContentsId: 42,
      origin: "https://example.com",
      permission: "geolocation",
      mediaTypes: [],
    });
    expect(timers.pendingCount).toBe(1);

    timers.fireAll();
    await expect(answered).resolves.toBe("block");
    expect(transport.resolveReply({ requestId: "req-2", decision: "allow-always" }, 42)).toBe(
      false,
    );
  });

  it("blocks immediately when there is no host target and when sendPrompt throws", async () => {
    const sent: BrowserPermissionPromptRequest[] = [];
    const timers = new ManualTimerPort();
    const transport = createBrowserPermissionPromptTransport({
      sendPrompt: (_hostWebContentsId, request) => {
        sent.push(request);
      },
      timers,
    });
    await expect(
      transport.ask({
        requestId: "req-no-host",
        partition: DEFAULT_PARTITION,
        browserId: null,
        hostWebContentsId: null,
        origin: "https://example.com",
        permission: "media",
        mediaTypes: [],
      }),
    ).resolves.toBe("block");
    expect(sent).toEqual([]);
    expect(timers.pendingCount).toBe(0);

    const throwingTimers = new ManualTimerPort();
    const throwingTransport = createBrowserPermissionPromptTransport({
      sendPrompt: () => {
        throw new Error("host window gone");
      },
      timers: throwingTimers,
    });
    await expect(
      throwingTransport.ask({
        requestId: "req-throws",
        partition: DEFAULT_PARTITION,
        browserId: "browser-1",
        hostWebContentsId: 42,
        origin: "https://example.com",
        permission: "geolocation",
        mediaTypes: [],
      }),
    ).resolves.toBe("block");
    expect(throwingTimers.pendingCount).toBe(0);
  });
});
