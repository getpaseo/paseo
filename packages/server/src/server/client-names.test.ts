import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { ClientNameStore } from "./client-names.js";

const logger = pino({ level: "silent" });
const directories: string[] = [];

function tempFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-client-names-"));
  directories.push(directory);
  return join(directory, "client-names.json");
}

async function openStore(
  filePath: string,
  options?: ConstructorParameters<typeof ClientNameStore>[2],
): Promise<ClientNameStore> {
  const store = new ClientNameStore(logger, filePath, options);
  await store.whenLoaded();
  return store;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("ClientNameStore", () => {
  test("stores normalized names in a private file and reloads them", async () => {
    const filePath = tempFile();
    const store = await openStore(filePath);
    await expect(store.set("client:owner:cid_a", "  Work\tPC ‮ ")).resolves.toBe("Work PC");
    expect(store.get("client:owner:cid_a")).toBe("Work PC");

    const reloaded = await openStore(filePath);
    expect(reloaded.get("client:owner:cid_a")).toBe("Work PC");
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  test("clears a name when given null or only whitespace", async () => {
    const filePath = tempFile();
    const store = await openStore(filePath);
    await store.set("client:owner:cid_a", "Phone");
    await store.set("client:owner:cid_b", "Laptop");
    await expect(store.set("client:owner:cid_a", null)).resolves.toBeNull();
    await expect(store.set("client:owner:cid_b", "   ")).resolves.toBeNull();
    expect(store.get("client:owner:cid_a")).toBeNull();
    expect(JSON.parse(readFileSync(filePath, "utf-8")).names).toEqual([]);
  });

  test("keeps the previous names when writing fails, and later writes still run", async () => {
    let fail = true;
    const store = await openStore(tempFile(), {
      write: async () => {
        if (fail) throw new Error("disk full");
      },
    });
    await expect(store.set("client:owner:cid_a", "Phone")).rejects.toThrow("disk full");
    expect(store.get("client:owner:cid_a")).toBeNull();
    fail = false;
    await expect(store.set("client:owner:cid_a", "Phone")).resolves.toBe("Phone");
  });

  test("applies concurrent renames in order", async () => {
    const filePath = tempFile();
    const store = await openStore(filePath);
    await Promise.all([
      store.set("client:owner:cid_a", "First"),
      store.set("client:owner:cid_a", "Second"),
      store.set("client:owner:cid_b", "Other"),
    ]);
    const reloaded = await openStore(filePath);
    expect(reloaded.get("client:owner:cid_a")).toBe("Second");
    expect(reloaded.get("client:owner:cid_b")).toBe("Other");
  });

  test("reports when loading finishes and ignores a corrupt file and invalid entries", async () => {
    const corrupt = tempFile();
    writeFileSync(corrupt, "{not json");
    const onLoaded = vi.fn();
    const empty = await openStore(corrupt, { onLoaded });
    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(empty.get("client:owner:cid_a")).toBeNull();

    const mixed = tempFile();
    writeFileSync(
      mixed,
      JSON.stringify({
        names: [
          { deviceKey: "client:owner:cid_a", name: "Phone" },
          { deviceKey: "", name: "No key" },
          { deviceKey: "client:owner:cid_b", name: "   " },
          { deviceKey: "client:owner:cid_c", name: 42 },
        ],
      }),
    );
    const store = await openStore(mixed);
    expect(store.get("client:owner:cid_a")).toBe("Phone");
    expect(store.get("client:owner:cid_b")).toBeNull();
    expect(store.get("client:owner:cid_c")).toBeNull();
  });
});
