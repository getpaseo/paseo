/**
 * Every way of leaving an item page, against a real React Navigation stack, Expo Router's queue of
 * imperative navigation, browser history and the web history guard. The one fake is the desktop
 * shell's confirm dialog, which answers asynchronously as Electron and native alerts do.
 */
import {
  createNavigationContainerRef,
  NavigationContainer,
  StackActions,
  type ParamListBase,
  useFocusEffect,
  usePreventRemoveContext,
  useRoute,
} from "expo-router/react-navigation";
import { router, useImperativeApiEmitter } from "expo-router/build/imperative-api";
import { useCallback, useEffect, useState, type ChangeEvent, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { installRouteLeavePopStateGuard } from "@/navigation/route-leave-guard";
import { createRealStack } from "@/navigation/route-location/testing";
import {
  SettingsLeaveGuard,
  useLeaveAfterOwnAction,
  useSettingsLeave,
  useSettingsUnsavedChanges,
} from "./unsaved-changes";

// The app installs this before Expo Router listens to browser history.
installRouteLeavePopStateGuard();

const SAVED = "saved";

interface Question {
  title: string;
  answer: (discard: boolean) => void;
}

let questions: Question[] = [];
/** Answers the Remove each page is waiting on, and resolves once the page has handled it. */
let removals = new Map<string, () => Promise<void>>();
/** The pages whose own leave has run. */
let ownLeaves: string[] = [];

function EditorPage({ name }: { name: string }): ReactElement {
  const [draft, setDraft] = useState(SAVED);
  const [copies, setCopies] = useState(0);
  const { preventedRoutes } = usePreventRemoveContext();
  const isGuarded = Boolean(preventedRoutes[useRoute().key]?.preventRemove);
  useSettingsUnsavedChanges({
    isDirty: draft !== SAVED,
    title: `Discard changes to ${name}?`,
    message: "Your edits will be lost.",
    confirmLabel: "Discard",
  });
  const { confirmLeave, confirmAction } = useSettingsLeave();
  const leaveAfterOwnAction = useLeaveAfterOwnAction();

  const type = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setDraft(event.target.value);
  }, []);
  const openOtherSection = useCallback(() => {
    confirmLeave(() => router.dismiss());
  }, [confirmLeave]);
  const duplicate = useCallback(() => {
    // The copy opens once the host has written it, so the draft has to outlast this.
    confirmAction(() => setCopies((count) => count + 1));
  }, [confirmAction]);
  const openOnTop = useCallback(() => {
    confirmLeave(() =>
      navigationRef.dispatch(StackActions.push("leave-page", { name: "details" })),
    );
  }, [confirmLeave]);
  // Projects: after Remove succeeds, the page closes through the screen's own guarded Back.
  const closeRemoved = useCallback(() => {
    ownLeaves.push(name);
    confirmLeave(() => router.dismiss());
  }, [confirmLeave, name]);
  const remove = useCallback(() => {
    let answerHost = () => {};
    const handled = new Promise<void>((resolve) => {
      answerHost = resolve;
    }).then(() => leaveAfterOwnAction(closeRemoved));
    removals.set(name, () => {
      answerHost();
      return handled;
    });
  }, [closeRemoved, leaveAfterOwnAction, name]);

  return (
    <div>
      <input data-testid={`${name}-draft`} value={draft} onChange={type} />
      <button type="button" data-testid={`${name}-other-section`} onClick={openOtherSection}>
        Other section
      </button>
      <button type="button" data-testid={`${name}-duplicate`} onClick={duplicate}>
        Duplicate
      </button>
      <output data-testid={`${name}-copies`}>{copies}</output>
      <output data-testid={`${name}-guarded`}>{String(isGuarded)}</output>
      <button type="button" data-testid={`${name}-open-on-top`} onClick={openOnTop}>
        Open on top
      </button>
      <button type="button" data-testid={`${name}-remove`} onClick={remove}>
        Remove
      </button>
    </div>
  );
}

function ListScreen(): ReactElement {
  return <div>List</div>;
}

function PageScreen({ route }: { route: { params?: object } }): ReactElement {
  const { name } = route.params as { name: string };
  // A parent's effects run after its children's, so the guard is listening once this renders.
  const [isInFront, setIsInFront] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setIsInFront(true);
      return () => setIsInFront(false);
    }, []),
  );
  return (
    <SettingsLeaveGuard>
      <EditorPage name={name} />
      <output data-testid={`${name}-in-front`}>{String(isInFront)}</output>
    </SettingsLeaveGuard>
  );
}

const Stack = createRealStack();
const navigationRef = createNavigationContainerRef<ParamListBase>();
const LINKING = {
  prefixes: [],
  config: { screens: { "leave-list": "leave-list", "leave-page": "leave-page/:name" } },
};

/** What Expo Router's own container does to dispatch `router.*` calls. */
function ImperativeQueue(): null {
  useImperativeApiEmitter(navigationRef as never);
  useEffect(() => {
    isRouterQueueRunning = true;
    return () => {
      isRouterQueueRunning = false;
    };
  }, []);
  return null;
}

/** Holding the queue stands in for a render so slow that the dispatch comes many tasks late. */
let holdRouterQueue: (held: boolean) => void = () => {};
let isRouterQueueRunning = false;

function HoldableImperativeQueue(): ReactElement | null {
  const [held, setHeld] = useState(false);
  holdRouterQueue = setHeld;
  return held ? null : <ImperativeQueue />;
}

function App(): ReactElement {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationContainer ref={navigationRef} linking={LINKING}>
        <Stack.Navigator initialRouteName="leave-list">
          <Stack.Screen name="leave-list" component={ListScreen} />
          <Stack.Screen name="leave-page" component={PageScreen} />
        </Stack.Navigator>
        <HoldableImperativeQueue />
      </NavigationContainer>
    </I18nextProvider>
  );
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const questionCount = () => questions.length;
const askedTitles = () => questions.map((question) => question.title);

function openPages(): string[] {
  const routes = navigationRef.getRootState().routes;
  return routes.flatMap((route) =>
    route.name === "leave-page" ? [(route.params as { name: string }).name] : [],
  );
}

async function openPage(name: string): Promise<void> {
  navigationRef.dispatch(StackActions.push("leave-page", { name }));
  await expect.poll(() => window.location.pathname).toBe(`/leave-page/${name}`);
  await expect.element(page.getByTestId(`${name}-in-front`)).toHaveTextContent("true");
}

async function edit(name: string): Promise<void> {
  await page.getByTestId(`${name}-draft`).fill("edited");
  // The navigator hears of the edit a render after the page does.
  await expect.element(page.getByTestId(`${name}-guarded`)).toHaveTextContent("true");
}

async function press(testId: string): Promise<void> {
  await page.getByTestId(testId).click();
}

function draftOf(name: string): string | undefined {
  return document.querySelector<HTMLInputElement>(`[data-testid="${name}-draft"]`)?.value;
}

async function answer(discard: boolean): Promise<void> {
  questions.at(-1)?.answer(discard);
  // Everything the answer runs directly is done by the next task. Navigation is waited for below.
  await nextTask();
}

/** The open item pages and the URL, which browser history reaches later than the navigator. */
async function expectOpenPages(...names: string[]): Promise<void> {
  const front = names.at(-1);
  await expect.poll(openPages).toEqual(names);
  await expect
    .poll(() => window.location.pathname)
    .toBe(front ? `/leave-page/${front}` : "/leave-list");
}

/** When this resolves the page's leave has run, or is waiting. */
async function finishRemoveOf(name: string): Promise<void> {
  const finish = removals.get(name);
  if (!finish) throw new Error(`${name} has no Remove waiting`);
  await finish();
}

const EXITS = {
  "a leave started in Settings": () => press("profile-other-section"),
  "the navigator removing the route, as native Back does": async () => navigationRef.goBack(),
  "browser Back": async () => window.history.back(),
};

/** "profile" over another page, edited, with its Remove answered while its question is open. */
async function finishRemoveWhileAsking(leave: () => Promise<void>): Promise<void> {
  // A second departure would take the page underneath with it.
  await openPage("underneath");
  await openPage("profile");
  await edit("profile");
  await press("profile-remove");

  await leave();
  await expect.poll(questionCount).toBe(1);
  await finishRemoveOf("profile");
  expect(ownLeaves).toEqual([]);
}

describe("leaving a Settings item page", () => {
  let root: Root;
  let container: HTMLDivElement;
  let originalUrl: string;

  beforeEach(async () => {
    // Real scheduling: `act` would reorder the commits these races depend on.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    originalUrl = window.location.href;
    questions = [];
    removals = new Map();
    ownLeaves = [];
    window.paseoDesktop = {
      dialog: {
        ask: (_message: string, options?: { title?: string }) =>
          new Promise<boolean>((resolve) => {
            questions.push({ title: options?.title ?? "", answer: resolve });
          }),
      },
    } as unknown as typeof window.paseoDesktop;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    root.render(<App />);
    await expect.poll(() => navigationRef.isReady()).toBe(true);
    await expect.poll(() => window.location.pathname).toBe("/leave-list");
  });

  afterEach(async () => {
    root.unmount();
    container.remove();
    delete window.paseoDesktop;
    await nextTask();
    window.history.replaceState(window.history.state, "", originalUrl);
  });

  describe.each(Object.entries(EXITS))("by %s", (_path, leave) => {
    it("asks once, and leaves when the edits are discarded", async () => {
      await openPage("profile");
      await edit("profile");

      await leave();
      await expect.poll(questionCount).toBe(1);
      await answer(true);

      await expectOpenPages();
      expect(questions).toHaveLength(1);
    });

    it("keeps the edits and the route on Cancel, and asks again next time", async () => {
      await openPage("profile");
      await edit("profile");

      await leave();
      await expect.poll(questionCount).toBe(1);
      await answer(false);

      await expectOpenPages("profile");
      expect(draftOf("profile")).toBe("edited");
      await leave();
      await expect.poll(questionCount).toBe(2);
      await answer(false);
      await expectOpenPages("profile");
    });

    it("leaves once when the question its Remove finished behind is canceled", async () => {
      await finishRemoveWhileAsking(leave);

      await answer(false);

      await expectOpenPages("underneath");
      expect(ownLeaves).toEqual(["profile"]);
      expect(questions).toHaveLength(1);
      // The next Back press goes on from there.
      window.history.back();
      await expectOpenPages();
    });

    it("goes once where the user was going when they discard after its Remove", async () => {
      await finishRemoveWhileAsking(leave);

      await answer(true);

      await expectOpenPages("underneath");
      expect(ownLeaves).toEqual([]);
      expect(questions).toHaveLength(1);
    });
  });

  describe("when a page's Remove finishes late", () => {
    it("leaves once the user is back from the screen opened over it", async () => {
      await openPage("underneath");
      await openPage("profile");
      await press("profile-remove");
      await press("profile-open-on-top");
      await expectOpenPages("underneath", "profile", "details");

      await finishRemoveOf("profile");
      expect(ownLeaves).toEqual([]);
      await expectOpenPages("underneath", "profile", "details");
      window.history.back();

      await expectOpenPages("underneath");
      expect(ownLeaves).toEqual(["profile"]);
    });

    it("does nothing once its page is gone", async () => {
      await openPage("underneath");
      await openPage("profile");
      await press("profile-remove");
      navigationRef.goBack();
      await expect.element(page.getByTestId("profile-draft")).not.toBeInTheDocument();

      await finishRemoveOf("profile");

      expect(ownLeaves).toEqual([]);
      await expectOpenPages("underneath");
    });
  });

  it("leaves without asking when nothing was edited", async () => {
    await openPage("profile");

    navigationRef.goBack();

    await expectOpenPages();
    expect(questions).toHaveLength(0);
  });

  it("asks one question and leaves once however often leaving is attempted", async () => {
    await openPage("underneath");
    await openPage("profile");
    await edit("profile");

    await press("profile-other-section");
    await press("profile-other-section");
    navigationRef.goBack();
    navigationRef.goBack();

    await expect.poll(questionCount).toBe(1);
    await answer(true);
    await expectOpenPages("underneath");
    expect(questions).toHaveLength(1);
  });

  it("asks once however late the navigation it approved is dispatched", async () => {
    await openPage("profile");
    await edit("profile");
    holdRouterQueue(true);
    await expect.poll(() => isRouterQueueRunning).toBe(false);

    await press("profile-other-section");
    await expect.poll(questionCount).toBe(1);
    await answer(true);
    expect(openPages()).toEqual(["profile"]);
    holdRouterQueue(false);

    await expectOpenPages();
    expect(questions).toHaveLength(1);
  });

  it("asks again for a page an approved leave left underneath", async () => {
    await openPage("profile");
    await edit("profile");

    await press("profile-open-on-top");
    await expect.poll(questionCount).toBe(1);
    await answer(true);
    await expectOpenPages("profile", "details");
    // Removes both screens without going back to the edited one first.
    navigationRef.dispatch(StackActions.popToTop());

    await expect.poll(questionCount).toBe(2);
    await answer(false);
    await expectOpenPages("profile", "details");
  });

  it("closes without asking once the page removed what it was editing", async () => {
    await openPage("profile");
    await edit("profile");

    await press("profile-remove");
    await finishRemoveOf("profile");

    await expectOpenPages();
    expect(questions).toHaveLength(0);
  });

  it("runs the action behind the question once and leaves the draft to it", async () => {
    await openPage("profile");
    await edit("profile");

    await press("profile-duplicate");
    await expect.poll(questionCount).toBe(1);
    await answer(true);

    // Rendered with whatever else answering did to the page's state.
    await expect.element(page.getByTestId("profile-copies")).toHaveTextContent("1");
    expect(draftOf("profile")).toBe("edited");
    navigationRef.goBack();
    await expect.poll(questionCount).toBe(2);
    await answer(false);
    await expectOpenPages("profile");
  });

  describe("with two screens stacked", () => {
    it("asks only for the screen in front", async () => {
      await openPage("underneath");
      await edit("underneath");
      await openPage("profile");
      await edit("profile");

      window.history.back();
      await expect.poll(questionCount).toBe(1);
      await answer(true);

      await expectOpenPages("underneath");
      expect(askedTitles()).toEqual(["Discard changes to profile?"]);
      expect(draftOf("underneath")).toBe("edited");
    });

    it("says nothing for edits on a screen that stays", async () => {
      await openPage("underneath");
      await edit("underneath");
      await openPage("profile");

      window.history.back();

      await expectOpenPages("underneath");
      expect(questions).toHaveLength(0);
    });
  });
});
