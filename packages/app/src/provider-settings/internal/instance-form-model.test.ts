import { describe, expect, it } from "vitest";
import type { NewInstance } from "./instance";
import { openInstanceForm, type InstanceFormModel } from "./instance-form-model";

/** A host that answers a creation only when the test says so. */
function fakeHost() {
  const requests: NewInstance[] = [];
  const settlers: Array<(added: boolean) => void> = [];
  return {
    requests,
    settle: (added: boolean) => settlers.shift()?.(added),
    addInstance(instance: NewInstance) {
      requests.push(instance);
      const added = new Promise<boolean>((resolve) => settlers.push(resolve));
      return { providerId: `${instance.baseId}-${requests.length}`, added };
    },
  };
}

function openForm(initialBaseId?: string): InstanceFormModel {
  return openInstanceForm({ initialBaseId, bases: ["claude", "codex"], creating: false });
}

describe("duplicate provider form", () => {
  it("copies the first provider into its own folder unless told otherwise", () => {
    expect(openForm().getState()).toEqual({
      baseId: "claude",
      name: "",
      instanceDir: true,
      creating: false,
      canCreate: false,
    });
    expect(openForm("codex").getState().baseId).toBe("codex");
  });

  it("creates what was picked and resolves with the new ID", async () => {
    const host = fakeHost();
    const form = openForm();
    form.setBase("codex");
    form.setName("Work");
    form.setInstanceDir(false);

    const created = form.submit(host.addInstance);
    host.settle(true);

    expect(await created).toBe("codex-1");
    expect(host.requests).toEqual([{ baseId: "codex", name: "Work", instanceDir: false }]);
  });

  it("waits for a name, a registered provider and the creation under way", async () => {
    const host = fakeHost();
    const form = openForm("removed");
    form.setName("Work");
    expect(form.getState().canCreate).toBe(false);

    form.setBase("claude");
    form.applyHost({ bases: ["claude"], creating: true });

    expect(form.getState().canCreate).toBe(false);
    expect(await form.submit(host.addInstance)).toBeNull();
    expect(host.requests).toEqual([]);
  });

  it("stays on the draft when the creation fails", async () => {
    const host = fakeHost();
    const form = openForm();
    form.setName("Work");

    const created = form.submit(host.addInstance);
    host.settle(false);

    expect(await created).toBeNull();
    expect(form.getState().name).toBe("Work");
  });

  it("opens nothing for a creation that finishes after its form closed", async () => {
    const host = fakeHost();
    const closed = openForm();
    closed.setName("Work");
    const late = closed.submit(host.addInstance);
    closed.close();
    const reopened = openForm();
    reopened.setName("Personal");

    host.settle(true);

    expect(await late).toBeNull();
    expect(reopened.getState()).toMatchObject({ name: "Personal", canCreate: true });
  });
});
