import { describe, expect, it } from "vitest";
import { createCredentialStorage } from "./internal/credential-storage";

class MemoryStore {
  readonly values: Map<string, string>;
  refuseReads = false;
  refuseWrites = false;
  refuseRemoves = false;

  constructor(entries: Record<string, string> = {}) {
    this.values = new Map(Object.entries(entries));
  }

  async getItem(key: string): Promise<string | null> {
    if (this.refuseReads) throw new Error("vault unavailable");
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    if (this.refuseWrites) throw new Error("vault unavailable");
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    if (this.refuseRemoves) throw new Error("storage unavailable");
    this.values.delete(key);
  }
}

const KEY = "@paseo:daemon-registry";

function setup(input: { vault?: Record<string, string>; plain?: Record<string, string> } = {}) {
  const vault = new MemoryStore(input.vault);
  const plainStorage = new MemoryStore(input.plain);
  const storage = createCredentialStorage({ vault, plainStorage });
  return { vault, plainStorage, storage };
}

describe("credential storage", () => {
  it("writes values to the vault and never to plain storage", async () => {
    const { vault, plainStorage, storage } = setup();

    await storage.setItem(KEY, "secret");

    expect(await storage.getItem(KEY)).toBe("secret");
    expect(vault.values.get(KEY)).toBe("secret");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("moves a value an older build left in plain storage into the vault", async () => {
    const { vault, plainStorage, storage } = setup({ plain: { [KEY]: "legacy" } });

    expect(await storage.getItem(KEY)).toBe("legacy");

    expect(vault.values.get(KEY)).toBe("legacy");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("finishes a move that stopped after the vault write", async () => {
    const { vault, plainStorage, storage } = setup({
      vault: { [KEY]: "legacy" },
      plain: { [KEY]: "legacy" },
    });

    expect(await storage.getItem(KEY)).toBe("legacy");

    expect(vault.values.get(KEY)).toBe("legacy");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("keeps the vault value over a plain copy a write did not get to remove", async () => {
    const { plainStorage, storage } = setup({
      vault: { [KEY]: "newer" },
      plain: { [KEY]: "older" },
    });

    expect(await storage.getItem(KEY)).toBe("newer");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("keeps a plain value readable while the vault refuses it, and moves it once the vault works", async () => {
    const vault = new MemoryStore();
    const plainStorage = new MemoryStore({ [KEY]: "legacy" });
    vault.refuseWrites = true;

    const firstLaunch = createCredentialStorage({ vault, plainStorage });
    expect(await firstLaunch.getItem(KEY)).toBe("legacy");
    expect(plainStorage.values.get(KEY)).toBe("legacy");

    vault.refuseWrites = false;
    const nextLaunch = createCredentialStorage({ vault, plainStorage });
    expect(await nextLaunch.getItem(KEY)).toBe("legacy");
    expect(vault.values.get(KEY)).toBe("legacy");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("keeps a plain value readable while the vault cannot be read", async () => {
    const { vault, plainStorage, storage } = setup({ plain: { [KEY]: "legacy" } });
    vault.refuseReads = true;

    expect(await storage.getItem(KEY)).toBe("legacy");
    expect(plainStorage.values.get(KEY)).toBe("legacy");
  });

  it("fails a read the vault refuses when plain storage has no value", async () => {
    const { vault, storage } = setup();
    vault.refuseReads = true;

    await expect(storage.getItem(KEY)).rejects.toThrow("vault unavailable");
  });

  it("reads the vault value while plain storage cannot be read", async () => {
    const { plainStorage, storage } = setup({ vault: { [KEY]: "secret" } });
    plainStorage.refuseReads = true;

    expect(await storage.getItem(KEY)).toBe("secret");
  });

  it("fails a read when the vault has no value and plain storage cannot be read", async () => {
    const { plainStorage, storage } = setup({ plain: { [KEY]: "legacy" } });
    plainStorage.refuseReads = true;

    await expect(storage.getItem(KEY)).rejects.toThrow("vault unavailable");
  });

  it("returns a moved value when plain storage fails to remove its copy", async () => {
    const { vault, plainStorage, storage } = setup({ plain: { [KEY]: "legacy" } });
    plainStorage.refuseRemoves = true;

    expect(await storage.getItem(KEY)).toBe("legacy");
    expect(vault.values.get(KEY)).toBe("legacy");
  });

  it("saves a write when plain storage fails to remove an older copy", async () => {
    const { vault, plainStorage, storage } = setup({ plain: { [KEY]: "legacy" } });
    plainStorage.refuseRemoves = true;

    await storage.setItem(KEY, "fresh");

    expect(vault.values.get(KEY)).toBe("fresh");
    expect(await storage.getItem(KEY)).toBe("fresh");

    plainStorage.refuseRemoves = false;
    await storage.getItem(KEY);
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("fails a write the vault refuses instead of writing to plain storage", async () => {
    const { vault, plainStorage, storage } = setup();
    vault.refuseWrites = true;

    await expect(storage.setItem(KEY, "secret")).rejects.toThrow("vault unavailable");
    expect(plainStorage.values.has(KEY)).toBe(false);
  });

  it("does not let a first read overwrite a write that started meanwhile", async () => {
    const { vault, storage } = setup({ plain: { [KEY]: "legacy" } });

    await Promise.all([storage.getItem(KEY), storage.setItem(KEY, "fresh")]);

    expect(await storage.getItem(KEY)).toBe("fresh");
    expect(vault.values.get(KEY)).toBe("fresh");
  });

  it("removes a value from the vault and from plain storage", async () => {
    const { vault, plainStorage, storage } = setup({
      vault: { [KEY]: "secret" },
      plain: { [KEY]: "legacy" },
    });

    await storage.removeItem(KEY);

    expect(await storage.getItem(KEY)).toBeNull();
    expect(vault.values.has(KEY)).toBe(false);
    expect(plainStorage.values.has(KEY)).toBe(false);
  });
});
