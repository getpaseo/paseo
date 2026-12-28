import { describe, expect, it } from "vitest";
import { openCustomCommandForm, type AddCustomCommand } from "./custom-command-form-model";
import type { NewCustomCommand } from "./custom-command";

function host(createdId: string | null = "my-agent") {
  const added: NewCustomCommand[] = [];
  const add: AddCustomCommand = (provider) => {
    added.push(provider);
    return Promise.resolve(createdId);
  };
  return { added, add };
}

function filled(command = "my-agent --acp") {
  const form = openCustomCommandForm({ creating: false });
  form.setName("My agent");
  form.setCommand(command);
  return form;
}

describe("custom command form", () => {
  it("needs a name and a command", () => {
    const form = openCustomCommandForm({ creating: false });
    expect(form.getState().canCreate).toBe(false);
    form.setName("My agent");
    form.setCommand("   ");
    expect(form.getState().canCreate).toBe(false);
    form.setCommand("my-agent");
    expect(form.getState().canCreate).toBe(true);
  });

  it("creates the provider with the command split into its arguments", async () => {
    const { added, add } = host();

    await expect(filled('my-agent --name "Work"').submit(add)).resolves.toBe("my-agent");

    expect(added).toEqual([{ name: "My agent", command: ["my-agent", "--name", "Work"] }]);
  });

  it("says what is wrong with a command and creates nothing until it is edited", async () => {
    const { added, add } = host();
    const form = filled('my-agent "--acp');
    expect(form.getState().problem).toBeNull();

    await expect(form.submit(add)).resolves.toBeNull();
    expect(form.getState().problem).toBe("unclosedQuote");
    expect(added).toEqual([]);

    form.setCommand('my-agent "--acp"');
    expect(form.getState().problem).toBeNull();
  });

  it("creates once while a creation is under way", async () => {
    const { added, add } = host();
    const form = filled();
    form.applyHost({ creating: true });

    await expect(form.submit(add)).resolves.toBeNull();

    expect(form.getState()).toMatchObject({ creating: true, canCreate: false });
    expect(added).toEqual([]);
  });

  it("resolves with nothing when nothing was added", async () => {
    await expect(filled().submit(host(null).add)).resolves.toBeNull();
  });
});
