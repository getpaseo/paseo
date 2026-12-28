import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DaemonRpcError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { materializeProviderImage } from "../agent/providers/provider-image-output.js";
import { hashDaemonPassword } from "../auth.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  makeOwnerIpcClient,
  makeTestDaemonClient,
  writeTestPlugin,
} from "./test-fixtures/access-e2e-harness.js";

const VERSION = resolveDaemonVersion(import.meta.url);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let daemon: TestPaseoDaemon;
let owner: DaemonClient;
/** Scoped to one directory, with `workspace.write`. */
let writer: DaemonClient;
/** Scoped to the same directory, without `workspace.write`. */
let reader: DaemonClient;
let scopedDir: string;
let uploadsDir: string;
let generatedDir: string;
let outsideSecret: string;

beforeEach(async () => {
  const root = await createTempDir("paseo-scoped-attachments-");
  scopedDir = path.join(root, "scoped");
  await mkdir(scopedDir);
  outsideSecret = path.join(root, "secret.png");
  await writeFile(outsideSecret, "outside secret");

  const authDir = await writeTestPlugin(
    "scoped-attachments-auth",
    VERSION,
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
const read = ["daemon.read", "workspace.read"] as const;
export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({
    id: "scoped-attachments",
    async authenticate(conn) {
      const user = conn.auth?.payload?.token;
      if (user !== "writer" && user !== "reader") return { type: "abstain" };
      return {
        type: "authenticated",
        identity: {
          type: "external",
          provider: "oidc",
          subject: user,
          label: user,
          permissions: user === "writer" ? [...read, "workspace.write"] : [...read],
        },
        scope: { pathPrefixes: [${JSON.stringify(scopedDir)}] },
      };
    },
  });
  return () => {};
}`,
  );
  daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    auth: { password: hashDaemonPassword("owner-pw") },
    plugins: { "scoped-attachments-auth": { source: "directory", path: authDir, enabled: true } },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  owner = makeOwnerIpcClient(daemon.ownerEndpoint!, VERSION, "clid_attachments_owner");
  writer = makeTestDaemonClient(url, VERSION, "clid_attachments_writer", {
    pluginAuth: { payload: { token: "writer" } },
  });
  reader = makeTestDaemonClient(url, VERSION, "clid_attachments_reader", {
    pluginAuth: { payload: { token: "reader" } },
  });
  await Promise.all([owner.connect(), writer.connect(), reader.connect()]);
  uploadsDir = path.join(daemon.paseoHome, "uploads");
  generatedDir = path.join(daemon.paseoHome, "paseo-attachments");
}, 60_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([writer?.close(), reader?.close(), owner?.close()]);
  await daemon?.close();
});

async function createScopedAgent(): Promise<string> {
  const { project } = await owner.addProject(scopedDir);
  const { workspace } = await owner.createWorkspace({
    source: { kind: "directory", path: scopedDir, projectId: project.projectId },
  });
  const agent = await owner.createAgent({
    workspaceId: workspace.id,
    provider: "claude",
    cwd: scopedDir,
  });
  return agent.id;
}

/** One image the owner uploaded and one an agent produced. */
async function saveAttachments(): Promise<{ uploadedImage: string; generatedImage: string }> {
  const uploaded = await owner.uploadFile({
    fileName: "photo.png",
    mimeType: "image/png",
    bytes: PNG,
  });
  vi.stubEnv("PASEO_HOME", daemon.paseoHome);
  const generated = await materializeProviderImage({
    data: PNG.toString("base64"),
    mimeType: "image/png",
  });
  expect(path.dirname(generated.path)).toBe(generatedDir);
  return { uploadedImage: uploaded.file!.path, generatedImage: generated.path };
}

async function expectAccessDenied(promise: Promise<unknown>, label: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, `${label} should be refused`).toBeInstanceOf(DaemonRpcError);
  expect((error as DaemonRpcError).code, label).toBe("access_denied");
}

const filesystemRoot = (file: string) => path.parse(file).root;

async function download(client: DaemonClient, cwd: string, file: string): Promise<Buffer> {
  const { token, error } = await client.requestDownloadToken(cwd, file);
  expect(error).toBeNull();
  const response = await fetch(
    `http://127.0.0.1:${daemon.port}/api/files/download?token=${encodeURIComponent(token!)}`,
  );
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

test("a scoped session with workspace.write uploads a file and sends it to its agent", async () => {
  const agentId = await createScopedAgent();
  const { file, error } = await writer.uploadFile({
    fileName: "photo.png",
    mimeType: "image/png",
    bytes: PNG,
    chunkSize: 16,
  });
  expect(error).toBeNull();
  await expect(readFile(file!.path)).resolves.toEqual(PNG);

  await writer.sendAgentMessage(agentId, "look at this", {
    attachments: [{ ...file!, role: "image" }],
  });
  const timeline = await writer.fetchAgentTimeline(agentId, { direction: "tail" });
  const sent = timeline.entries.map(({ item }) => item).find(({ type }) => type === "user_message");
  expect(sent).toMatchObject({
    text: "look at this",
    images: [{ id: file!.id, path: file!.path, mimeType: "image/png" }],
  });
}, 20_000);

test("a scoped session without workspace.write cannot upload", async () => {
  await expectAccessDenied(
    reader.uploadFile({ fileName: "photo.png", mimeType: "image/png", bytes: PNG }),
    "read-only upload",
  );
});

test("scoped sessions preview and download exact attachment files", async () => {
  const { uploadedImage, generatedImage } = await saveAttachments();
  for (const client of [writer, reader]) {
    for (const file of [uploadedImage, generatedImage]) {
      const targets = [
        { cwd: filesystemRoot(file), path: file },
        { cwd: path.dirname(file), path: path.basename(file) },
      ];
      for (const target of targets) {
        const preview = await client.readFile(target.cwd, target.path);
        expect(Buffer.from(preview.bytes)).toEqual(PNG);
        await expect(download(client, target.cwd, target.path)).resolves.toEqual(PNG);
        const watch = await client.subscribeFile(target, () => {});
        expect(watch.initial.status).toBe("ready");
        await watch.unsubscribe();
      }
    }
  }
}, 20_000);

test("scoped sessions cannot list the attachment directories", async () => {
  const { uploadedImage } = await saveAttachments();
  const directories = [uploadsDir, path.dirname(uploadedImage), generatedDir];
  for (const directory of directories) {
    await expectAccessDenied(writer.listDirectory(directory, "."), `list ${directory}`);
    await expectAccessDenied(
      writer.listDirectory(filesystemRoot(directory), directory),
      `list ${directory} from the root`,
    );
  }
});

test("scoped sessions cannot change attachments", async () => {
  const { uploadedImage, generatedImage } = await saveAttachments();
  for (const file of [uploadedImage, generatedImage]) {
    const target = { cwd: filesystemRoot(file), path: file };
    await expectAccessDenied(
      writer.writeFile({ ...target, content: "x", expectedModifiedAt: new Date(0).toISOString() }),
      `write ${file}`,
    );
    await expectAccessDenied(writer.deleteFileEntry(target), `delete ${file}`);
    await expectAccessDenied(
      writer.renameFileEntry({ ...target, name: "x.png" }),
      `rename ${file}`,
    );
    await expectAccessDenied(writer.duplicateFileEntry(target), `duplicate ${file}`);
    await expectAccessDenied(
      writer.createFileEntry({
        cwd: path.dirname(file),
        parentPath: ".",
        name: "new.png",
        kind: "file",
      }),
      `create beside ${file}`,
    );
    await expect(readFile(file)).resolves.toEqual(PNG);
  }
});

test("scoped sessions cannot reach other files through the attachment directories", async () => {
  const { uploadedImage } = await saveAttachments();
  const uploadDir = path.dirname(uploadedImage);
  const nested = path.join(uploadDir, "nested", "deep.png");
  await mkdir(path.dirname(nested));
  const misplaced = [
    nested,
    path.join(uploadsDir, "loose.png"),
    path.join(uploadsDir, "upload_not-a-uuid", "photo.png"),
    path.join(generatedDir, "notes.png"),
    path.join(generatedDir, `.pending-${randomUUID()}`),
    path.join(daemon.paseoHome, "desktop-attachments", "photo.png"),
  ];
  for (const file of misplaced) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "not an attachment");
  }
  const links = [
    path.join(uploadDir, "link.png"),
    path.join(generatedDir, `${"a".repeat(64)}.png`),
  ];
  // Creating file symlinks needs elevation on Windows.
  if (process.platform !== "win32") {
    for (const link of links) await symlink(outsideSecret, link);
  }
  const linkedDir = path.join(uploadsDir, `upload_${randomUUID()}`);
  await symlink(
    path.dirname(outsideSecret),
    linkedDir,
    process.platform === "win32" ? "junction" : "dir",
  );
  const unreachable = [
    ...misplaced,
    ...(process.platform === "win32" ? [] : links),
    path.join(linkedDir, path.basename(outsideSecret)),
  ];
  for (const file of unreachable) {
    await access(file);
    await expectAccessDenied(writer.readFile(filesystemRoot(file), file), `read ${file}`);
    await expectAccessDenied(
      writer.requestDownloadToken(filesystemRoot(file), file),
      `download ${file}`,
    );
  }
  for (const escape of ["../../daemon.log", "../../config.json", "../../../secret.png"]) {
    await expectAccessDenied(writer.readFile(uploadDir, escape), `read ${escape}`);
    await expectAccessDenied(
      writer.readFile(filesystemRoot(uploadDir), `${uploadDir}/${escape}`),
      `read ${escape} from the root`,
    );
  }
});

test("scoped sessions cannot read host diagnostics, which include the daemon log", async () => {
  await expectAccessDenied(writer.collectDiagnostics(), "writer diagnostics");
  await expectAccessDenied(reader.collectDiagnostics(), "reader diagnostics");
  await expect(owner.collectDiagnostics()).resolves.toMatchObject({
    diagnostic: expect.stringContaining("Daemon log tail"),
  });
});
