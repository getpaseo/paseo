import { afterEach, expect, it } from "vitest";
import { useSessionStore } from "@/stores/session-store";
import { createPluginHostAppearanceContext } from "./appearance-context";

afterEach(() => {
  useSessionStore.getState().clearSession("srv_kind");
});

it("reads detected machine kinds from the session store and notifies only when one changes", () => {
  const context = createPluginHostAppearanceContext();
  const store = useSessionStore.getState();
  store.initializeSession("srv_kind", null);
  let updates = 0;
  const unsubscribe = context.subscribe(() => updates++);

  store.updateSessionServerInfo("srv_kind", {
    serverId: "srv_kind",
    hostname: null,
    version: "1.0.0",
    machineKind: "mini",
  });
  expect(context.getDetectedMachineKind("srv_kind")).toBe("mini");
  expect(updates).toBe(1);

  store.updateSessionServerInfo("srv_kind", {
    serverId: "srv_kind",
    hostname: null,
    version: "1.0.1",
    machineKind: "mini",
  });
  expect(updates).toBe(1);

  unsubscribe();
  store.updateSessionServerInfo("srv_kind", {
    serverId: "srv_kind",
    hostname: null,
    version: "1.0.1",
    machineKind: "laptop",
  });
  expect(updates).toBe(1);
  expect(context.getDetectedMachineKind("missing")).toBeNull();
});

it("reports no local host outside the desktop app", () => {
  expect(createPluginHostAppearanceContext().getLocalServerId()).toEqual({
    status: "resolved",
    serverId: null,
  });
});
