import { describe, expect, it } from "vitest";
import {
  createActionRegistry,
  createActionScopeStore,
  DuplicateActionError,
  InvalidActionIdError,
  type ActionInvocation,
  type OrderOwners,
} from "@/actions";

function createHarness(input: { orderOwners?: OrderOwners } = {}) {
  const scopes = createActionScopeStore();
  const errors: Array<{ error: unknown; actionId: string; owner: string | null }> = [];
  const registry = createActionRegistry({
    scopes,
    ...(input.orderOwners ? { orderOwners: input.orderOwners } : {}),
    onError: (error, info) => errors.push({ error, ...info }),
  });
  return { scopes, registry, errors };
}

function registerRunner(
  registry: ReturnType<typeof createHarness>["registry"],
  input: { id: string; owner: string | null; context?: "global" | "workspace" | "agent" },
  ran: Array<string | null>,
) {
  return registry.registerAction({
    id: input.id,
    title: input.id,
    owner: input.owner,
    ...(input.context ? { context: input.context } : {}),
    run: (invocation) => {
      ran.push(invocation.owner);
    },
  });
}

describe("ActionScopeStore", () => {
  it("lists active scopes outermost first, with the latest activation innermost", () => {
    const scopes = createActionScopeStore();
    const list = scopes.activate("inbox/list");
    const popover = scopes.activate("inbox/popover");
    expect(scopes.getActiveScopes()).toEqual(["inbox/list", "inbox/popover"]);
    expect([scopes.depthOf(list), scopes.depthOf(popover)]).toEqual([1, 2]);

    popover.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/list"]);
    expect(scopes.depthOf(popover)).toBeNull();
    list.release();
    expect(scopes.getActiveScopes()).toEqual([]);
  });

  it("keeps a name active until every activation releases, at its innermost position", () => {
    const scopes = createActionScopeStore();
    const first = scopes.activate("inbox/list");
    const popover = scopes.activate("inbox/popover");
    const second = scopes.activate("inbox/list");
    expect(scopes.getActiveScopes()).toEqual(["inbox/popover", "inbox/list"]);

    second.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/list", "inbox/popover"]);
    second.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/list", "inbox/popover"]);

    first.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/popover"]);
    popover.release();
  });

  it("notifies only when the active scope order changes and keeps snapshots stable", () => {
    const scopes = createActionScopeStore();
    let notifications = 0;
    scopes.subscribe(() => {
      notifications += 1;
    });

    const first = scopes.activate("a/one");
    const snapshot = scopes.getActiveScopes();
    expect(notifications).toBe(1);
    expect(scopes.getActiveScopes()).toBe(snapshot);

    const again = scopes.activate("a/one");
    expect(notifications).toBe(1);
    again.release();
    expect(notifications).toBe(1);

    first.release();
    expect(notifications).toBe(2);
  });

  it("rejects empty scope names", () => {
    const scopes = createActionScopeStore();
    expect(() => scopes.activate("  ")).toThrow(/non-empty/);
  });
});

describe("ActionScopeStore overlays", () => {
  it("hides the scopes beneath an open overlay and keeps the scopes inside it", () => {
    const scopes = createActionScopeStore();
    const list = scopes.activate("inbox/list");
    const dialog = scopes.activate("paseo/dialog", { covers: true });
    const field = scopes.activate("inbox/field", { parent: dialog });

    expect(scopes.getActiveScopes()).toEqual(["paseo/dialog", "inbox/field"]);
    expect(scopes.depthOf(list)).toBeNull();
    expect([scopes.depthOf(dialog), scopes.depthOf(field)]).toEqual([1, 2]);

    field.release();
    dialog.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/list"]);
    expect(scopes.depthOf(list)).toBe(1);
    list.release();
  });

  it("keeps a scope that activates beneath an open overlay hidden until the overlay closes", () => {
    const scopes = createActionScopeStore();
    const dialog = scopes.activate("paseo/dialog", { covers: true });
    const list = scopes.activate("inbox/list");

    expect(scopes.getActiveScopes()).toEqual(["paseo/dialog"]);
    expect(scopes.depthOf(list)).toBeNull();

    dialog.release();
    expect(scopes.getActiveScopes()).toEqual(["inbox/list"]);
    list.release();
  });

  it("lets an overlay opened from inside another overlay hide the outer one's scopes", () => {
    const scopes = createActionScopeStore();
    const dialog = scopes.activate("paseo/dialog", { covers: true });
    const list = scopes.activate("inbox/list", { parent: dialog });
    const menu = scopes.activate("paseo/menu", { covers: true, parent: list });
    const popoverList = scopes.activate("inbox/list", { parent: menu });

    expect(scopes.getActiveScopes()).toEqual(["paseo/menu", "inbox/list"]);
    expect(scopes.depthOf(list)).toBeNull();
    expect(scopes.depthOf(popoverList)).toBe(2);

    popoverList.release();
    menu.release();
    expect(scopes.getActiveScopes()).toEqual(["paseo/dialog", "inbox/list"]);
    expect(scopes.depthOf(list)).toBe(2);
    list.release();
    dialog.release();
  });

  it("does not run a handler whose scope an overlay hides, and runs it again once it closes", () => {
    const { registry, scopes } = createHarness();
    const calls: string[] = [];
    const list = scopes.activate("inbox/list");
    registry.registerHandler(
      "inbox/item.next",
      () => {
        calls.push("list");
      },
      { scope: list },
    );

    const dialog = scopes.activate("paseo/dialog", { covers: true });
    expect(registry.canDispatch("inbox/item.next")).toBe(false);
    expect(registry.dispatch("inbox/item.next")).toBe(false);

    dialog.release();
    expect(registry.dispatch("inbox/item.next")).toBe(true);
    expect(calls).toEqual(["list"]);
    list.release();
  });

  it("hides a handler mounted in no scope while an overlay is open, and still runs the action's run", () => {
    const { registry, scopes } = createHarness();
    const calls: string[] = [];
    registry.registerAction({
      id: "paseo/workspace.archive",
      title: "Archive",
      run: () => void calls.push("run"),
    });
    // Like the archive handler for the open workspace, which no surface scope encloses.
    registry.registerHandler("paseo/workspace.archive", () => void calls.push("open workspace"));

    const menu = scopes.activate("paseo/menu", { covers: true });
    expect(registry.dispatch("paseo/workspace.archive")).toBe(true);
    expect(registry.dispatch("paseo/workspace.archive", { beneath: "paseo/menu" })).toBe(true);

    menu.release();
    expect(registry.dispatch("paseo/workspace.archive")).toBe(true);
    expect(calls).toEqual(["run", "open workspace", "open workspace"]);
  });

  it("runs the handler beneath a named overlay, as the Command Center does for the row the user picked", () => {
    const { registry, scopes } = createHarness();
    const calls: string[] = [];
    const list = scopes.activate("inbox/list");
    registry.registerHandler("inbox/item.next", () => void calls.push("list"), { scope: list });
    const dialog = scopes.activate("paseo/dialog", { covers: true });
    const commandCenter = scopes.activate("paseo/command-center", { covers: true });
    registry.registerHandler("inbox/item.next", () => void calls.push("dialog"), {
      scope: scopes.activate("inbox/list", { parent: dialog }),
    });

    const beneath = { beneath: "paseo/command-center" };
    expect(registry.canDispatch("inbox/item.next")).toBe(false);
    expect(registry.canDispatch("inbox/item.next", beneath)).toBe(true);
    expect(registry.dispatch("inbox/item.next", beneath)).toBe(true);
    // The dialog the Command Center opened over still hides the screen beneath it.
    expect(calls).toEqual(["dialog"]);
    expect(scopes.getActiveScopes()).toEqual(["paseo/command-center"]);

    commandCenter.release();
    dialog.release();
    list.release();
  });
});

describe("ActionRegistry", () => {
  it("validates namespaced action ids", () => {
    const { registry } = createHarness();
    expect(() => registry.registerAction({ id: "no-namespace", title: "Bad" })).toThrow(
      InvalidActionIdError,
    );
    const noop = () => {};
    expect(() => registry.registerHandler("inbox/", noop)).toThrow(InvalidActionIdError);
    expect(() => registry.registerAction({ id: "inbox/item.next", title: "Next" })).not.toThrow();
  });

  it("notifies on registration and keeps cleanup idempotent", () => {
    const { registry } = createHarness();
    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });
    const unregister = registry.registerAction({ id: "inbox/refresh", title: "Refresh" });
    expect(notifications).toBe(1);
    unregister();
    unregister();
    expect(notifications).toBe(2);
    expect(registry.getAction("inbox/refresh")).toBeNull();
  });

  it("defaults to the global context and no owner", () => {
    const { registry } = createHarness();
    registry.registerAction({ id: "paseo/settings.open", title: "Open settings" });
    expect(registry.getAction("paseo/settings.open")).toEqual({
      id: "paseo/settings.open",
      title: "Open settings",
      context: "global",
      owners: [null],
    });
  });
});

describe("ActionRegistry owners", () => {
  it("merges two owners of one id into one action, and removing either leaves the other", () => {
    for (const [removed, remaining] of [
      ["host-1", "host-2"],
      ["host-2", "host-1"],
    ] as const) {
      const { registry } = createHarness();
      const ran: Array<string | null> = [];
      const unregister = {
        "host-1": registerRunner(registry, { id: "inbox/refresh", owner: "host-1" }, ran),
        "host-2": registerRunner(registry, { id: "inbox/refresh", owner: "host-2" }, ran),
      };
      expect(registry.listActions()).toHaveLength(1);
      expect(registry.getAction("inbox/refresh")?.owners).toEqual(["host-1", "host-2"]);

      unregister[removed]();
      expect(registry.getAction("inbox/refresh")?.owners).toEqual([remaining]);
      expect(registry.dispatch("inbox/refresh")).toBe(true);
      expect(ran).toEqual([remaining]);
    }
  });

  it("rejects a second registration of the same id by the same owner", () => {
    const { registry } = createHarness();
    registry.registerAction({ id: "inbox/refresh", title: "Refresh", owner: "host-1" });
    expect(() =>
      registry.registerAction({ id: "inbox/refresh", title: "Again", owner: "host-1" }),
    ).toThrow(DuplicateActionError);
    registry.registerAction({ id: "paseo/settings.open", title: "Open settings" });
    expect(() => registry.registerAction({ id: "paseo/settings.open", title: "Again" })).toThrow(
      DuplicateActionError,
    );
    expect(registry.getAction("inbox/refresh")?.title).toBe("Refresh");
  });

  it("runs owners in registration order by default", () => {
    const { registry } = createHarness();
    const ran: Array<string | null> = [];
    registerRunner(registry, { id: "inbox/sync", owner: "host-b" }, ran);
    registerRunner(registry, { id: "inbox/sync", owner: "host-a" }, ran);
    registry.dispatch("inbox/sync");
    expect(ran).toEqual(["host-b"]);
  });

  it("asks the injected rule which owners run, in which order", () => {
    let active = "host-a";
    const { registry } = createHarness({
      orderOwners: (action) => {
        const rest = action.context === "global" ? action.owners : [];
        return [active, ...rest.filter((owner) => owner !== active)];
      },
    });
    const ran: Array<string | null> = [];
    registerRunner(registry, { id: "inbox/sync", owner: "host-b" }, ran);
    registerRunner(registry, { id: "inbox/sync", owner: "host-a" }, ran);
    registerRunner(registry, { id: "inbox/open", owner: "host-b", context: "workspace" }, ran);

    registry.dispatch("inbox/sync");
    expect(ran).toEqual(["host-a"]);

    expect(registry.canDispatch("inbox/open")).toBe(false);
    expect(registry.dispatch("inbox/open")).toBe(false);
    active = "host-b";
    expect(registry.dispatch("inbox/open")).toBe(true);
    expect(ran).toEqual(["host-a", "host-b"]);
  });
});

describe("ActionRegistry mounted handlers", () => {
  it("runs the handler in the innermost active scope, whichever registered first", () => {
    for (const order of [
      ["list", "popover"],
      ["popover", "list"],
    ] as const) {
      const { registry, scopes } = createHarness();
      const activations = {
        list: scopes.activate("inbox/list"),
        popover: scopes.activate("inbox/popover"),
      };
      const calls: string[] = [];
      for (const name of order) {
        registry.registerHandler(
          "inbox/item.next",
          () => {
            calls.push(name);
          },
          { scope: activations[name] },
        );
      }

      expect(registry.dispatch("inbox/item.next")).toBe(true);
      expect(calls).toEqual(["popover"]);

      activations.popover.release();
      expect(registry.dispatch("inbox/item.next")).toBe(true);
      expect(calls).toEqual(["popover", "list"]);
      activations.list.release();
    }
  });

  it("does not run a scoped handler once its scope activation is released", () => {
    const { registry, scopes } = createHarness();
    const calls: string[] = [];
    const list = scopes.activate("inbox/list");
    registry.registerHandler(
      "inbox/item.next",
      () => {
        calls.push("scoped");
      },
      { scope: list },
    );

    expect(registry.dispatch("inbox/item.next")).toBe(true);
    list.release();
    expect(registry.canDispatch("inbox/item.next")).toBe(false);
    expect(registry.dispatch("inbox/item.next")).toBe(false);
    expect(calls).toEqual(["scoped"]);
  });

  it("runs only the active pane when two panes mount the same scope name", () => {
    for (const activePane of ["a", "b"] as const) {
      const { registry, scopes } = createHarness();
      const panes = { a: scopes.activate("inbox/list"), b: scopes.activate("inbox/list") };
      const calls: string[] = [];
      for (const pane of ["a", "b"] as const) {
        registry.registerHandler(
          "inbox/item.next",
          () => {
            calls.push(pane);
          },
          { scope: panes[pane] },
        );
      }
      panes[activePane === "a" ? "b" : "a"].release();

      expect(registry.dispatch("inbox/item.next")).toBe(true);
      expect(calls).toEqual([activePane]);
      expect(scopes.getActiveScopes()).toEqual(["inbox/list"]);
    }
  });

  it("prefers an active scoped handler over an unscoped one", () => {
    const { registry, scopes } = createHarness();
    const calls: string[] = [];
    registry.registerHandler("inbox/item.next", () => {
      calls.push("unscoped");
    });
    registry.dispatch("inbox/item.next");

    const list = scopes.activate("inbox/list");
    registry.registerHandler(
      "inbox/item.next",
      () => {
        calls.push("scoped");
      },
      { scope: list },
    );
    registry.dispatch("inbox/item.next");
    list.release();
    expect(calls).toEqual(["unscoped", "scoped"]);
  });

  it("tries equal handlers earliest first, skips disabled ones and falls through on decline", () => {
    const { registry } = createHarness();
    const calls: string[] = [];
    let declines = true;
    let enabled = true;
    registry.registerHandler("inbox/item.next", () => {
      calls.push("declining");
      return declines ? { handled: false } : undefined;
    });
    registry.registerHandler(
      "inbox/item.next",
      () => {
        calls.push("toggled");
      },
      { enabled: () => enabled },
    );
    registry.registerHandler("inbox/item.next", () => {
      calls.push("last");
    });

    expect(registry.dispatch("inbox/item.next")).toBe(true);
    expect(calls).toEqual(["declining", "toggled"]);

    enabled = false;
    calls.length = 0;
    expect(registry.dispatch("inbox/item.next")).toBe(true);
    expect(calls).toEqual(["declining", "last"]);

    declines = false;
    calls.length = 0;
    expect(registry.dispatch("inbox/item.next")).toBe(true);
    expect(calls).toEqual(["declining"]);
  });

  it("runs the action's run after every handler declines", () => {
    const { registry } = createHarness();
    const ran: Array<string | null> = [];
    registerRunner(registry, { id: "inbox/refresh", owner: null }, ran);
    registry.registerHandler("inbox/refresh", () => ({ handled: false }));
    expect(registry.dispatch("inbox/refresh")).toBe(true);
    expect(ran).toEqual([null]);
  });

  it("passes the index through unchanged", () => {
    const { registry } = createHarness();
    const invocations: ActionInvocation[] = [];
    registry.registerHandler("inbox/item.open", (invocation) => {
      invocations.push(invocation);
    });
    registry.dispatch("inbox/item.open", { index: 3 });
    expect(invocations).toEqual([{ actionId: "inbox/item.open", owner: null, index: 3 }]);
  });

  it("passes the key and its modifiers through, and leaves both out of a keyless dispatch", () => {
    const { registry } = createHarness();
    const invocations: ActionInvocation[] = [];
    registry.registerHandler("inbox/item.open", (invocation) => {
      invocations.push(invocation);
    });
    registry.dispatch("inbox/item.open", { key: "Escape", modifiers: ["shift"] });
    registry.dispatch("inbox/item.open");
    // Strict: a keyless dispatch must not carry `key: undefined`.
    expect(invocations).toStrictEqual([
      { actionId: "inbox/item.open", owner: null, key: "Escape", modifiers: ["shift"] },
      { actionId: "inbox/item.open", owner: null },
    ]);
  });
});

describe("ActionRegistry errors", () => {
  it("routes sync throws and async rejections from runs and handlers to onError", async () => {
    const { registry, errors } = createHarness();
    const syncError = new Error("sync");
    const asyncError = new Error("async");
    const handlerError = new Error("handler async");

    registry.registerAction({
      id: "inbox/sync.fail",
      title: "Sync fail",
      run: () => {
        throw syncError;
      },
    });
    registry.registerAction({
      id: "inbox/async.fail",
      title: "Async fail",
      owner: "host-a",
      run: async () => {
        throw asyncError;
      },
    });
    registry.registerHandler("inbox/handler.fail", async () => {
      throw handlerError;
    });

    expect(registry.dispatch("inbox/sync.fail")).toBe(true);
    expect(registry.dispatch("inbox/async.fail")).toBe(true);
    expect(registry.dispatch("inbox/handler.fail")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(errors).toEqual([
      { error: syncError, actionId: "inbox/sync.fail", owner: null },
      { error: asyncError, actionId: "inbox/async.fail", owner: "host-a" },
      { error: handlerError, actionId: "inbox/handler.fail", owner: null },
    ]);
  });
});
