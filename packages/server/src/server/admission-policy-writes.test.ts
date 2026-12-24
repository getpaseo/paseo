import { afterAll, afterEach, describe, expect, test } from "vitest";
import { ACCESS_PERMISSION_PRESETS, type AccessPolicy } from "@getpaseo/protocol/access";
import { openOfflineAccess } from "./access/offline.js";
import { createDeviceKey } from "./test-utils/admission-client.js";
import {
  createAdmissionHosts,
  describePolicy,
  PASSWORD,
  PASSWORD_HASH,
  signedIn,
  type PasswordSource,
  type RunningHost,
  type StoredAccess,
} from "./test-utils/admission-host.js";
import type { DaemonClient } from "./test-utils/daemon-client.js";

/**
 * A password and the stored access setting do not write each other. The one exception is the single
 * adoption of a setting an earlier build enforced without storing it.
 */

const hosts = createAdmissionHosts();

type AccessInvitationTarget = Parameters<DaemonClient["createAccessInvitation"]>[0];

const COLLABORATOR = [...ACCESS_PERMISSION_PRESETS.collaborator];
const LATE_INVITE: AccessInvitationTarget = {
  targetKind: "new_account",
  targetLabel: "Late",
  targetPermissions: COLLABORATOR,
};

afterEach(() => hosts.stopAll());
afterAll(() => hosts.dispose());

/** The policy as the host holds it, including when it was last written. */
async function policyOf(host: RunningHost): Promise<AccessPolicy> {
  return (await (await host.operator()).getAccessStatus()).policy;
}

/** The stored policy, read by restarting the host without a password. */
async function storedPolicy(host: RunningHost): Promise<AccessPolicy> {
  return policyOf(await hosts.restart(host, "none"));
}

/** Run a passwordless host over stored access off, and report its stored policy either side. */
async function storedAround(
  change: (host: RunningHost) => Promise<void>,
): Promise<{ before: AccessPolicy; after: AccessPolicy }> {
  const host = await hosts.start("off", "none");
  const before = await policyOf(host);
  await change(host);
  return { before, after: await storedPolicy(host) };
}

describe("stored access after a password touches the host", () => {
  test.each<PasswordSource>(["none", "config.json", "PASEO_PASSWORD"])(
    "booting with a password from %s writes nothing, and the stored setting is reported",
    async (password) => {
      for (const seeded of ["off", "relay only", "everywhere"] as const) {
        const host = await hosts.start(seeded, "none");
        const before = await policyOf(host);

        const booted = await hosts.restart(host, password);
        const reported = await policyOf(booted);

        expect(describePolicy(before)).toBe(seeded);
        expect({ reported, stored: await storedPolicy(booted) }).toEqual({
          reported: before,
          stored: before,
        });
      }
    },
  );

  test("setting and changing a password on a running host writes nothing", async () => {
    const { before, after } = await storedAround(async (host) => {
      const operator = await host.operator();
      await operator.setDaemonPassword({ password: PASSWORD });
      await operator.setDaemonPassword({ password: "rotated-password" });
    });

    expect(after).toEqual(before);
  });

  test("a config reload that brings a password writes nothing", async () => {
    const { before, after } = await storedAround((host) =>
      host.reloadConfigPassword(PASSWORD_HASH),
    );

    expect(after).toEqual(before);
  });

  test("the stopped-daemon CLI opens a password home without writing to it", async () => {
    const host = await hosts.start("off", "none");
    const before = await policyOf(host);
    await host.reloadConfigPassword(PASSWORD_HASH);
    await hosts.stop(host);

    const offline = await openOfflineAccess({ paseoHome: host.paseoHome });
    const { policy } = offline.getStatus();
    offline.close();

    expect([policy, await storedPolicy(host)]).toEqual([before, before]);
  });
});

async function reportedAccess(host: RunningHost): Promise<StoredAccess> {
  return describePolicy(await policyOf(host));
}

/** The stored setting, without the time it was written. */
async function storedAccess(host: RunningHost): Promise<StoredAccess> {
  return describePolicy(await storedPolicy(host));
}

async function forEachStored(
  observe: (stored: StoredAccess) => Promise<StoredAccess>,
): Promise<Record<StoredAccess, StoredAccess>> {
  return {
    off: await observe("off"),
    "relay only": await observe("relay only"),
    everywhere: await observe("everywhere"),
  };
}

const UNCHANGED = { off: "off", "relay only": "relay only", everywhere: "everywhere" };

/** An Owner device only: what a password sign-in on an earlier build leaves behind. */
async function hostWithOwnerDeviceOnly(): Promise<RunningHost> {
  const host = await hosts.startFresh("none");
  const invitation = await (
    await host.operator()
  ).createAccessInvitation({ targetKind: "existing_account", targetAccountId: "owner" });
  signedIn(await host.connect("direct", { key: createDeviceKey(), invite: invitation.token }));
  return host;
}

describe("the one-time adoption of the setting a password used to enforce", () => {
  test.each<PasswordSource>(["config.json", "PASEO_PASSWORD"])(
    "stores access on for a host with a password from %s and invited people",
    async (password) => {
      const adopted = await forEachStored(async (seeded) =>
        reportedAccess(await hosts.upgrade(await hosts.start(seeded, "none"), password)),
      );

      expect(adopted).toEqual({
        off: "everywhere",
        "relay only": "everywhere",
        everywhere: "everywhere",
      });
    },
  );

  test("leaves a host without a password as it was", async () => {
    const adopted = await forEachStored(async (seeded) =>
      reportedAccess(await hosts.upgrade(await hosts.start(seeded, "none"), "none")),
    );

    expect(adopted).toEqual(UNCHANGED);
  });

  test("leaves a password host that never had access state off", async () => {
    const host = await hosts.startFresh("PASEO_PASSWORD");

    expect([await reportedAccess(host), await storedAccess(host)]).toEqual(["off", "off"]);
  });

  test("leaves a password host that only its Owner signed in to off", async () => {
    const host = await hosts.upgrade(await hostWithOwnerDeviceOnly(), "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("off");
  });

  test.each<AccessInvitationTarget>([
    LATE_INVITE,
    { targetKind: "existing_account", targetAccountId: "owner" },
  ])("stores access on while an invite to a $targetKind is still unused", async (invitation) => {
    const fresh = await hosts.startFresh("none");
    await (await fresh.operator()).createAccessInvitation(invitation);

    const host = await hosts.upgrade(fresh, "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("everywhere");
  });

  test.each([
    {
      invite: "expired",
      spoil: async (host: RunningHost) => {
        await (await host.operator()).createAccessInvitation({ ...LATE_INVITE, expiresInMs: 1 });
      },
    },
    {
      invite: "revoked",
      spoil: async (host: RunningHost) => {
        const operator = await host.operator();
        const { invitation } = await operator.createAccessInvitation(LATE_INVITE);
        await operator.revokeAccessInvitation(invitation.id);
      },
    },
  ])("leaves a password host off when its only invite is $invite", async ({ spoil }) => {
    const fresh = await hosts.startFresh("none");
    await spoil(fresh);

    const host = await hosts.upgrade(fresh, "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("off");
  });

  test("leaves a password host off once every invited person was revoked", async () => {
    const seeded = await hosts.start("off", "none");
    const operator = await seeded.operator();
    await operator.revokeAccessAccount(seeded.seed.teammate.accountId);
    for (const { id } of (await operator.listAccessInvitations()).invitations) {
      await operator.revokeAccessInvitation(id);
    }

    const host = await hosts.upgrade(seeded, "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("off");
  });

  test("does not undo an owner who turns access off afterwards", async () => {
    const adopted = await hosts.upgrade(await hosts.start("off", "none"), "PASEO_PASSWORD");
    await (await adopted.operator()).setAccessPolicy({ mode: "open" });

    const host = await hosts.restart(adopted, "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("relay only");
  });

  test("does not run for a host that had no password at the first start", async () => {
    const upgraded = await hosts.upgrade(await hosts.start("off", "none"), "none");

    const host = await hosts.restart(upgraded, "PASEO_PASSWORD");

    expect(await reportedAccess(host)).toBe("off");
  });

  test("does not overrule an owner who turned access off before the first start", async () => {
    const host = await hosts.upgrade(
      await hosts.start("off", "none"),
      "PASEO_PASSWORD",
      async (paseoHome) => {
        const offline = await openOfflineAccess({ paseoHome });
        offline.setPolicy({ mode: "open" });
        offline.close();
      },
    );

    expect(await reportedAccess(host)).toBe("off");
  });
});
