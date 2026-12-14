import React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionRegistryProvider,
  ActionScope,
  createActionRegistry,
  createActionScopeStore,
  useActionHandler,
  useActionScope,
} from "@/actions";

const NEXT = "inbox/item.next";

function createRegistries() {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  actions.registerAction({ id: NEXT, title: "Next" });
  return { scopes, actions };
}

function List({ name, ran }: { name: string; ran: string[] }) {
  const scope = useActionScope("inbox/list", { active: true });
  useActionHandler(
    NEXT,
    () => {
      ran.push(name);
    },
    { scope },
  );
  return null;
}

function Surface({ active, children }: { active: boolean; children: React.ReactNode }) {
  const activation = useActionScope("inbox/surface", { active });
  return <ActionScope activation={activation}>{children}</ActionScope>;
}

function Dialog({ open, children }: { open: boolean; children: React.ReactNode }) {
  const cover = useActionScope("paseo/dialog", { active: open, covers: true });
  return open ? <ActionScope activation={cover}>{children}</ActionScope> : null;
}

afterEach(cleanup);

describe("useActionScope", () => {
  it("keeps a scope mounted in an inactive surface inactive until the surface activates", () => {
    const registries = createRegistries();
    const ran: string[] = [];
    const app = (active: boolean) => (
      <ActionRegistryProvider {...registries}>
        <Surface active={active}>
          <List name="list" ran={ran} />
        </Surface>
      </ActionRegistryProvider>
    );
    const view = render(app(false));

    expect(registries.scopes.getActiveScopes()).toEqual([]);
    expect(registries.actions.dispatch(NEXT)).toBe(false);

    view.rerender(app(true));
    expect(registries.scopes.getActiveScopes()).toEqual(["inbox/surface", "inbox/list"]);
    act(() => {
      registries.actions.dispatch(NEXT);
    });
    expect(ran).toEqual(["list"]);
  });

  it("gives the key to the list inside an open dialog, and back to the list beneath on close", () => {
    const registries = createRegistries();
    const ran: string[] = [];
    const app = (open: boolean) => (
      <ActionRegistryProvider {...registries}>
        <List name="beneath" ran={ran} />
        <Surface active>
          <Dialog open={open}>
            <List name="inside" ran={ran} />
          </Dialog>
        </Surface>
      </ActionRegistryProvider>
    );
    const view = render(app(true));

    expect(registries.scopes.getActiveScopes()).toEqual(["paseo/dialog", "inbox/list"]);
    registries.actions.dispatch(NEXT);

    view.rerender(app(false));
    registries.actions.dispatch(NEXT);
    expect(ran).toEqual(["inside", "beneath"]);
  });

  it("opens an overlay from inside an inactive surface", () => {
    const registries = createRegistries();
    const ran: string[] = [];
    render(
      <ActionRegistryProvider {...registries}>
        <List name="beneath" ran={ran} />
        <Surface active={false}>
          <Dialog open>
            <List name="inside" ran={ran} />
          </Dialog>
        </Surface>
      </ActionRegistryProvider>,
    );

    registries.actions.dispatch(NEXT);
    expect(ran).toEqual(["inside"]);
  });

  it("takes a key in the same commit that shows the list active", () => {
    const registries = createRegistries();
    const ran: string[] = [];
    const root = createRoot(document.createElement("div"));
    const app = (active: boolean) => (
      <ActionRegistryProvider {...registries}>
        <Surface active>
          <ActiveList active={active} ran={ran} />
        </Surface>
      </ActionRegistryProvider>
    );
    flushSync(() => root.render(app(false)));

    // A click that activates the list commits synchronously, and the key comes before any later task.
    flushSync(() => root.render(app(true)));
    registries.actions.dispatch(NEXT);

    expect(ran).toEqual(["list"]);
    root.unmount();
  });
});

function ActiveList({ active, ran }: { active: boolean; ran: string[] }) {
  const scope = useActionScope("inbox/list", { active });
  useActionHandler(
    NEXT,
    () => {
      ran.push("list");
    },
    { scope },
  );
  return null;
}
