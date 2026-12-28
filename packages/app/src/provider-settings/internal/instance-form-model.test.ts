import { describe, expect, it } from "vitest";
import type { NewInstance } from "./instance";
import { openInstanceForm, type InstanceFormModel } from "./instance-form-model";

function fakeHost(createdId: string | null = "codex-1") {
  const requests: NewInstance[] = [];
  return {
    requests,
    addInstance(instance: NewInstance) {
      requests.push(instance);
      return Promise.resolve(createdId);
    },
  };
}

function openForm(initialBaseId?: string): InstanceFormModel {
  return openInstanceForm({ initialBaseId, bases: ["claude", "codex"], creating: false });
}

describe("duplicate provider form", () => {
  it("selects the first provider unless a base is specified", () => {
    expect(openForm().getState()).toEqual({
      baseId: "claude",
      name: "",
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

    await expect(form.submit(host.addInstance)).resolves.toBe("codex-1");

    expect(host.requests).toEqual([{ baseId: "codex", name: "Work" }]);
  });

  it("waits for a name, a registered provider and the creation under way", async () => {
    const host = fakeHost();
    const form = openForm("removed");
    form.setName("Work");
    expect(form.getState().canCreate).toBe(false);

    form.setBase("claude");
    form.applyHost({ bases: ["claude"], creating: true });

    expect(form.getState().canCreate).toBe(false);
    await expect(form.submit(host.addInstance)).resolves.toBeNull();
    expect(host.requests).toEqual([]);
  });

  it("stays on the draft when nothing was added", async () => {
    const form = openForm();
    form.setName("Work");

    await expect(form.submit(fakeHost(null).addInstance)).resolves.toBeNull();

    expect(form.getState().name).toBe("Work");
  });
});
