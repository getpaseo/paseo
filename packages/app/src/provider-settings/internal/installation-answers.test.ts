import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type {
  ProviderInstallation,
  ProviderInstallationUpdateCheck,
} from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import { fetchQueryOptions } from "@/data/query";
import {
  asksAboutInstallation,
  installationQuery,
  readInstallation,
  readUpdates,
  updateCheckQuery,
  type InstallationSubject,
} from "./installation-answers";
import { hostWith } from "./settings-host";

interface Request<Result> {
  provider: string;
  answer: (result: Result) => void;
  fail: (message: string) => void;
}

/** A host that answers each inspection and update check only when told to. */
function installationHost() {
  const inspections: Request<ProviderInstallation>[] = [];
  const updateChecks: Request<ProviderInstallationUpdateCheck>[] = [];
  const client: NonNullable<InstallationSubject["client"]> = {
    inspectProviderInstallation: (provider) =>
      new Promise((resolve) => {
        const answered = { requestId: "inspect", provider };
        inspections.push({
          provider,
          answer: (installation) => resolve({ ...answered, installation, error: null }),
          fail: (error) => resolve({ ...answered, installation: null, error }),
        });
      }),
    checkProviderUpdates: (provider) =>
      new Promise((resolve) => {
        const answered = { requestId: "updates", provider };
        updateChecks.push({
          provider,
          answer: (updateCheck) => resolve({ ...answered, updateCheck, error: null }),
          fail: (error) => resolve({ ...answered, updateCheck: null, error }),
        });
      }),
  };
  return { client, inspections, updateChecks };
}

const installed = (version: string): ProviderInstallation => ({
  inspection: { status: "installed", version },
});
const unreadable: ProviderInstallation = {
  inspection: { status: "error", message: "Could not run the program" },
};
const newer = (version: string): ProviderInstallationUpdateCheck => ({
  status: "available",
  versions: [version],
});

type Entry = Pick<ProviderSnapshotEntry, "instanceSettings">;

/** A provider entry with a required API key, saved with these values. */
function saved(values: Record<string, unknown> = {}, { keyStored = true } = {}): Entry {
  return {
    instanceSettings: {
      fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
      values: values as NonNullable<Entry["instanceSettings"]>["values"],
      secretStatus: { apiKey: keyStored },
    },
  };
}

const keyMissing = saved({}, { keyStored: false });

function subject(
  client: InstallationSubject["client"],
  overrides: Partial<InstallationSubject> = {},
): InstallationSubject {
  return {
    serverId: "host",
    provider: "claude-work",
    entry: saved(),
    supported: true,
    client,
    disconnectedMessage: "Host disconnected",
    ...overrides,
  };
}

/** The two reads a provider's page makes, wired as its hook wires them. */
function openPage(queryClient: QueryClient, first: InstallationSubject) {
  let shown = first;
  const installation = new QueryObserver(queryClient, fetchQueryOptions(installationQuery(shown)));
  const state = () => readInstallation(queryClient, shown, installation.getCurrentResult());
  const updates = new QueryObserver(
    queryClient,
    fetchQueryOptions(updateCheckQuery(shown, state())),
  );
  const followInstallation = () =>
    updates.setOptions(fetchQueryOptions(updateCheckQuery(shown, state())));
  installation.subscribe(followInstallation);
  updates.subscribe(() => {});
  followInstallation();
  return {
    show(next: InstallationSubject) {
      shown = next;
      installation.setOptions(fetchQueryOptions(installationQuery(next)));
      followInstallation();
    },
    read() {
      const current = state();
      return {
        installation: current,
        updates: readUpdates(queryClient, shown, current, updates.getCurrentResult()),
      };
    },
  };
}

const newQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const checking = { installation: { status: "loading" }, updates: { status: "hidden" } };
const showing = (version: string, available: string) => ({
  installation: { status: "ready", installation: installed(version) },
  updates: { status: "ready", updateCheck: newer(available) },
});
const noSection = { installation: { status: "unsupported" }, updates: { status: "hidden" } };

/** Opens a page and lets the host answer both reads. */
async function openAnswered(
  queryClient: QueryClient,
  host: ReturnType<typeof installationHost>,
  overrides: Partial<InstallationSubject> = {},
) {
  const page = openPage(queryClient, subject(host.client, overrides));
  host.inspections[0]?.answer(installed("1.0.0"));
  await expect.poll(() => host.updateChecks.length).toBe(1);
  host.updateChecks[0]?.answer(newer("2.0.0"));
  await expect.poll(page.read).toEqual(showing("1.0.0", "2.0.0"));
  return page;
}

describe("a provider's installation", () => {
  it("is asked for again after a setting is saved, keeping the last answers until then", async () => {
    const host = installationHost();
    const page = await openAnswered(newQueryClient(), host);

    page.show(subject(host.client, { entry: saved({ baseUrl: "https://llm.example.test" }) }));

    expect(page.read()).toEqual(showing("1.0.0", "2.0.0"));
    await expect.poll(() => [host.inspections.length, host.updateChecks.length]).toEqual([2, 2]);
    host.inspections[1]?.answer(installed("1.1.0"));
    host.updateChecks[1]?.answer(newer("2.1.0"));
    await expect.poll(page.read).toEqual(showing("1.1.0", "2.1.0"));
  });

  it("says Checking only when the last answer was not a success", async () => {
    const host = installationHost();
    const page = openPage(newQueryClient(), subject(host.client));
    expect(page.read()).toEqual(checking);

    host.inspections[0]?.answer(unreadable);
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: unreadable } });

    page.show(subject(host.client, { entry: saved({ configDir: "a" }) }));
    expect(page.read()).toEqual(checking);
    host.inspections[1]?.answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });

    page.show(subject(host.client, { entry: saved({ configDir: "b" }) }));
    expect(page.read().installation).toEqual({
      status: "ready",
      installation: installed("1.0.0"),
    });
    host.inspections[2]?.fail("Timed out");
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "error", message: "Timed out" } });

    // The success from before the failure does not come back.
    page.show(subject(host.client, { entry: saved({ configDir: "c" }) }));
    expect(page.read()).toEqual(checking);
  });

  it("does not keep an update check that could not tell", async () => {
    const host = installationHost();
    const page = openPage(newQueryClient(), subject(host.client));
    host.inspections[0]?.answer(installed("1.0.0"));
    await expect.poll(() => host.updateChecks.length).toBe(1);
    host.updateChecks[0]?.answer({ status: "error", message: "Registry unreachable" });
    await expect.poll(() => page.read().updates.status).toBe("ready");

    page.show(subject(host.client, { entry: saved({ configDir: "a" }) }));

    expect(page.read()).toEqual({
      installation: { status: "ready", installation: installed("1.0.0") },
      updates: { status: "loading" },
    });
  });

  it.each([
    { from: "another host", to: { serverId: "host-b" } },
    { from: "another provider", to: { provider: "codex" } },
  ])("shows nothing from $from, and inspects before checking for updates", async ({ to }) => {
    const queryClient = newQueryClient();
    const host = installationHost();
    const page = await openAnswered(queryClient, host);
    const other = installationHost();

    page.show(subject(other.client, to));

    expect(page.read()).toEqual(checking);
    await expect.poll(() => other.inspections.length).toBe(1);
    expect(other.updateChecks).toHaveLength(0);
    other.inspections[0]?.answer(installed("9.0.0"));
    await expect.poll(() => other.updateChecks.length).toBe(1);
    expect(page.read()).toEqual({
      installation: { status: "ready", installation: installed("9.0.0") },
      updates: { status: "loading" },
    });
  });

  it("is neither shown nor asked for while a required secret is missing", async () => {
    const host = installationHost();
    const missing = subject(host.client, { entry: keyMissing });
    const page = openPage(newQueryClient(), missing);

    expect(page.read()).toEqual(noSection);
    expect(asksAboutInstallation(missing)).toBe(false);
    expect([host.inspections.length, host.updateChecks.length]).toEqual([0, 0]);

    page.show(subject(host.client));
    await expect.poll(() => host.inspections.length).toBe(1);
  });

  it("leaves the page when the secret is cleared, without asking again", async () => {
    const host = installationHost();
    const page = await openAnswered(newQueryClient(), host);

    page.show(subject(host.client, { entry: keyMissing }));

    expect(page.read()).toEqual(noSection);
    expect([host.inspections.length, host.updateChecks.length]).toEqual([1, 1]);
  });

  it("is not asked for before the host's snapshot names the provider", () => {
    const host = installationHost();
    openPage(newQueryClient(), subject(host.client, { entry: null }));

    expect(host.inspections).toHaveLength(0);
  });
});

describe("saving a secret", () => {
  /** A page that follows the snapshot the writer reads, as the app's does. */
  function secretPage(keyStored: boolean) {
    const settings = hostWith({});
    const host = installationHost();
    const snapshotKey = providersSnapshotQueryKey("host");
    const entry = (stored: boolean): ProviderSnapshotEntry => ({
      provider: "claude-work",
      status: "ready",
      enabled: true,
      ...saved({}, { keyStored: stored }),
    });
    const publish = (stored: boolean) =>
      settings.queryClient.setQueryData(snapshotKey, {
        requestId: "push",
        entries: [entry(stored)],
        generatedAt: "pushed",
      });
    publish(keyStored);
    const page = openPage(settings.queryClient, subject(host.client, { entry: entry(keyStored) }));
    /** Writes the key. The host's push reaches the page before the writer's own read returns. */
    const writeKey = async (value: string) => {
      const written = settings.writer().saveSecret("apiKey", value);
      await expect.poll(() => settings.snapshots.length).toBeGreaterThan(0);
      publish(true);
      page.show(subject(host.client, { entry: entry(true) }));
      settings.snapshots.shift()?.("after the write", [entry(true)]);
      await written;
      // What the write set off runs in promise callbacks, which a timer outlasts.
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { host, page, writeKey };
  }

  it("asks once when the key is saved for the first time", async () => {
    const { host, writeKey } = secretPage(false);

    await writeKey("sk-first");

    expect(host.inspections).toHaveLength(1);
  });

  it("asks again when a stored key is replaced, keeping the last answers", async () => {
    const { host, page, writeKey } = secretPage(true);
    host.inspections[0]?.answer(installed("1.0.0"));
    await expect.poll(() => host.updateChecks.length).toBe(1);
    host.updateChecks[0]?.answer(newer("2.0.0"));
    await expect.poll(page.read).toEqual(showing("1.0.0", "2.0.0"));

    await writeKey("sk-replaced");

    await expect.poll(() => [host.inspections.length, host.updateChecks.length]).toEqual([2, 2]);
    expect(page.read()).toEqual(showing("1.0.0", "2.0.0"));
  });

  it("drops a request made before the key was replaced", async () => {
    const { host, page, writeKey } = secretPage(true);

    await writeKey("sk-replaced");

    await expect.poll(() => host.inspections.length).toBe(2);
    host.inspections[0]?.answer(installed("0.9.0"));
    host.inspections[1]?.answer(installed("1.0.0"));
    await expect
      .poll(page.read)
      .toMatchObject({ installation: { status: "ready", installation: installed("1.0.0") } });
  });
});
