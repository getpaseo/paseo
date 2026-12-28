import { describe, expect, it } from "vitest";
import { HostConfirmations } from "./host-confirmation";

const savedHost = { serverId: "srv_saved", label: "MacBook Pro" };

describe("HostConfirmations for an opened direct link", () => {
  it("asks about the saved host by name and the address the link dials", async () => {
    const confirmations = new HostConfirmations();
    const answered = confirmations.confirmDirectLogin(savedHost, "192.168.1.20:6767");

    const pending = confirmations.getPending();
    expect(pending).toEqual({
      id: expect.any(Number),
      kind: "replaceLogin",
      serverId: "srv_saved",
      savedLabel: "MacBook Pro",
      directEndpoint: "192.168.1.20:6767",
    });
    confirmations.answer(pending!.id, true);

    await expect(answered).resolves.toBe(true);
  });

  it("leaves a newer question waiting when its own attempt has already aborted", async () => {
    const confirmations = new HostConfirmations();
    void confirmations.confirmDirectLogin(savedHost, "192.168.1.20:6767");
    const attempt = new AbortController();
    attempt.abort();

    await expect(
      confirmations.confirmDirectLogin(savedHost, "10.0.0.2:6767", attempt.signal),
    ).resolves.toBe(false);

    expect(confirmations.getPending()).toMatchObject({ directEndpoint: "192.168.1.20:6767" });
  });
});
