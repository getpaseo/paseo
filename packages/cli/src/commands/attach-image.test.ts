import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { runAttachImage } from "./attach-image.js";
import { createCliForArgv } from "../cli.js";

it("prints a durable Markdown link for the explicitly selected local home", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-image-"));
  const home = path.join(root, "local home");
  const source = path.join(root, "preview.png");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1r0AAAAASUVORK5CYII=",
    "base64",
  );
  const digest = createHash("sha256").update(bytes).digest("hex");
  const saved = path.join(home, "paseo-attachments", digest + ".png");
  const argv = ["attach-image", source, "--home", home];
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await writeFile(source, bytes);
    const cli = await createCliForArgv(argv);
    cli.exitOverride();
    await cli.parseAsync(argv, { from: "user" });
    await rm(source);
    expect(output).toHaveBeenCalledWith("![Image](" + pathToFileURL(saved).href + ")\n");
    expect(await readFile(saved)).toEqual(bytes);
  } finally {
    output.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses non-images and remote targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-image-"));
  try {
    const file = path.join(root, "fake.png");
    await writeFile(file, "text");
    await expect(
      runAttachImage(file, { daemonTarget: { kind: "instance", home: root } }),
    ).rejects.toThrow("Expected a PNG");
    await expect(
      runAttachImage(file, { daemonTarget: { kind: "endpoint", host: "127.0.0.1:1234" } }),
    ).rejects.toThrow("local home");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
