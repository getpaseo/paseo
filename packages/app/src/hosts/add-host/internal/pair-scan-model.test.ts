import { describe, expect, it, vi } from "vitest";
import type { ConnectionLinkImport, LinkPairing } from "@/runtime/host-runtime";
import { openPairScan, type PairScanModel } from "./pair-scan-model";

const LINK = "https://app.paseo.sh/#offer=abc";
const PAIRING: LinkPairing = {
  submit: async () => ({ status: "cancelled" }),
  submitDirect: async () => ({ status: "cancelled" }),
};

/** The host runtime's side of a scan: each import resolves with the next queued outcome. */
function createScanner(outcomes: ConnectionLinkImport[]) {
  const imports: string[] = [];
  const connected: string[] = [];
  const scan = openPairScan({
    importConnectionLink: async (link) => {
      imports.push(link);
      const outcome = outcomes.shift();
      if (!outcome) throw new Error("No outcome queued for this import");
      return outcome;
    },
    onConnected: (serverId) => connected.push(serverId),
  });
  return { scan, imports, connected };
}

async function settled(scan: PairScanModel): Promise<void> {
  await vi.waitFor(() => expect(scan.getState().status).not.toBe("pairing"));
}

describe("openPairScan", () => {
  it("stops scanning after Cancel until the user scans again", async () => {
    const { scan, imports } = createScanner([{ status: "cancelled" }, { status: "cancelled" }]);

    scan.scan(LINK);
    await settled(scan);

    // The code is still in front of the camera.
    scan.scan(LINK);
    scan.scan(LINK);
    await Promise.resolve();
    expect(imports).toEqual([LINK]);
    expect(scan.getState()).toEqual({ status: "stopped" });

    scan.scanAgain();
    scan.scan(LINK);
    await settled(scan);
    expect(imports).toEqual([LINK, LINK]);
  });

  it("starts one attempt per code while pairing, and ignores codes that are not pairing links", async () => {
    const { scan, imports, connected } = createScanner([
      { status: "connected", serverId: "srv_scan" },
    ]);

    scan.scan("https://example.com/not-a-pairing-link");
    expect(scan.getState()).toEqual({ status: "scanning" });

    scan.scan(LINK);
    scan.scan(LINK);
    await settled(scan);

    expect(imports).toEqual([LINK]);
    expect(connected).toEqual(["srv_scan"]);
    scan.scan(LINK);
    expect(imports).toEqual([LINK]);
  });

  it("imports a scanned invited direct link and ignores a direct address without an invite", async () => {
    const direct = "tcp://100.87.114.102:33367?invite=paseo_inv_test";
    const { scan, imports, connected } = createScanner([
      { status: "connected", serverId: "srv_direct" },
    ]);

    scan.scan("tcp://100.87.114.102:33367");
    expect(scan.getState()).toEqual({ status: "scanning" });

    scan.scan(direct);
    await settled(scan);

    expect(imports).toEqual([direct]);
    expect(connected).toEqual(["srv_direct"]);
  });

  it.each([
    {
      status: "password_required",
      helloRejection: { reason: "password_required", accepts: ["password"] },
    },
    { status: "refused", helloRejection: { reason: "invite_used", accepts: ["invite"] } },
    { status: "failed", message: "Server disconnected" },
  ] as const)(
    "opens the pairing sheet on a code that did not connect ($status), until it closes",
    async (failure) => {
      const resume = { link: LINK, pairing: PAIRING, failure };
      const { scan, imports } = createScanner([{ status: "unpaired", resume }]);

      scan.scan(LINK);
      await settled(scan);
      expect(scan.getState()).toEqual({ status: "unpaired", resume });
      scan.scan(LINK);

      scan.closeSheet();
      scan.scan(LINK);

      expect(scan.getState()).toEqual({ status: "stopped" });
      expect(imports).toEqual([LINK]);
    },
  );

  it("says a code is for another host than the one the scan was opened for", async () => {
    const { scan } = createScanner([{ status: "wrong_host", serverId: "srv_other" }]);

    scan.scan(LINK);
    await settled(scan);

    expect(scan.getState()).toEqual({
      status: "stopped",
      wrongHost: { serverId: "srv_other" },
    });
  });

  it("does not navigate for an attempt that finishes after the screen closed", async () => {
    let finish: (outcome: ConnectionLinkImport) => void = () => {};
    const connected: string[] = [];
    const scan = openPairScan({
      importConnectionLink: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      onConnected: (serverId) => connected.push(serverId),
    });

    scan.scan(LINK);
    scan.close();
    finish({ status: "connected", serverId: "srv_scan" });
    await Promise.resolve();

    expect(connected).toEqual([]);
  });
});
