import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import type { HubCredentialStore, StoredHubCredential } from "./credentials.js";
import { HubCommandError } from "./error.js";
import { runHubExport } from "./export.js";
import { HubHttpClient } from "./hub-client/index.js";

const directories: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Hub trigger export", () => {
  it("uses the active login and writes one self-contained YAML file per trigger", async () => {
    const cwd = await temporaryDirectory();
    const credentials = new MemoryCredentials({
      origin: "https://hub.test",
      credential: "stored-secret",
    });
    const requests: Array<{ origin: string; credential: string }> = [];

    const result = await runHubExport(
      undefined,
      {},
      {
        cwd: () => cwd,
        env: {},
        credentials,
        reporter: { progress() {} },
        hub: {
          async listTriggers(origin, credential) {
            requests.push({ origin, credential });
            return [
              {
                id: "a50e05af-4f20-4c8f-8dcc-58e5ea360663",
                name: "slack-help",
                enabled: true,
                format: "single_run",
                yaml: "name: slack-help\nenabled: true\n",
              },
            ];
          },
        },
      },
    );

    assert.deepEqual(requests, [{ origin: "https://hub.test", credential: "stored-secret" }]);
    assert.equal(
      await readFile(path.join(cwd, ".paseo", "triggers", "slack-help.yml"), "utf8"),
      "name: slack-help\nenabled: true\n",
    );
    assert.deepEqual(result.data, {
      origin: "https://hub.test",
      directory: path.join(cwd, ".paseo", "triggers"),
      exported: 1,
      unchanged: 0,
    });
  });

  it("leaves identical files alone and refuses to overwrite changed files without --force", async () => {
    const cwd = await temporaryDirectory();
    const destination = path.join(cwd, "trigger.yml");
    const credentials = new MemoryCredentials({ origin: "https://hub.test", credential: "secret" });
    const dependencies = {
      cwd: () => cwd,
      env: {},
      credentials,
      reporter: { progress() {} },
      hub: {
        listTriggers: async () => [
          {
            id: "a50e05af-4f20-4c8f-8dcc-58e5ea360663",
            name: "trigger",
            enabled: true,
            format: "single_run" as const,
            yaml: "name: trigger\n",
          },
        ],
      },
    };
    await writeFile(destination, "name: trigger\n");
    assert.equal((await runHubExport(".", {}, dependencies)).data.unchanged, 1);

    await writeFile(destination, "local changes\n");
    await assert.rejects(runHubExport(".", {}, dependencies), (error: unknown) => {
      assert.ok(error instanceof HubCommandError);
      assert.equal(error.code, "HUB_EXPORT_CONFLICT");
      return true;
    });
    await runHubExport(".", { force: true }, dependencies);
    assert.equal(await readFile(destination, "utf8"), "name: trigger\n");
  });

  it("exports single_run, workflow_v2, and unknown future trigger formats over HTTP", async () => {
    const cwd = await temporaryDirectory();
    const v1Yaml = "name: slack-help\nenabled: true\n";
    const v2Yaml =
      "version: 2\nname: triage-v2\non:\n  manual.run: {}\ninitial: start\nstates:\n  start:\n    kind: agent\n";
    const futureYaml = "version: 3\nname: future-v3\n";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          triggers: [
            {
              id: "a50e05af-4f20-4c8f-8dcc-58e5ea360663",
              name: "slack-help",
              enabled: true,
              format: "single_run",
              yaml: v1Yaml,
            },
            {
              id: "b61f16b0-5031-4d90-9edd-69f6fb471774",
              name: "triage-v2",
              enabled: true,
              format: "workflow_v2",
              yaml: v2Yaml,
            },
            {
              id: "c72027c1-6142-4e01-afee-7a070c582885",
              name: "future-v3",
              enabled: true,
              format: "workflow_v3",
              yaml: futureYaml,
            },
          ],
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const result = await runHubExport(
      undefined,
      {},
      {
        cwd: () => cwd,
        env: {},
        credentials: new MemoryCredentials({ origin, credential: "stored-secret" }),
        reporter: { progress() {} },
        hub: new HubHttpClient(),
      },
    );

    assert.equal(result.data.exported, 3);
    assert.equal(
      await readFile(path.join(cwd, ".paseo", "triggers", "slack-help.yml"), "utf8"),
      v1Yaml,
    );
    assert.equal(
      await readFile(path.join(cwd, ".paseo", "triggers", "triage-v2.yml"), "utf8"),
      v2Yaml,
    );
    assert.equal(
      await readFile(path.join(cwd, ".paseo", "triggers", "future-v3.yml"), "utf8"),
      futureYaml,
    );
  });
});

class MemoryCredentials implements HubCredentialStore {
  constructor(private readonly record: StoredHubCredential) {}

  active(): StoredHubCredential {
    return this.record;
  }

  get(origin: string): StoredHubCredential | null {
    return origin === this.record.origin ? this.record : null;
  }

  save(): void {}
  logoutActive(): StoredHubCredential {
    return this.record;
  }
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-hub-export-"));
  directories.push(directory);
  return directory;
}
