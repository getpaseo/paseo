import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openSearch, randomSchedule, scriptedSource, seeds } from "./test/search-dsl";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("local matches are on screen when the keystroke returns", () => {
  const archive = scriptedSource("archive", {
    holds: ["billing-retry", "billing-webhook", "receipts"],
  });
  const search = openSearch(archive);

  search.type("bil");

  search.shows("billing-retry", "billing-webhook");
  expect(search.isSearching()).toBe(true);
});

test("a late batch lands after every placed row", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");

  await archive.hostAnswers("billing-2019", "old-billing-export");

  search.shows("billing-retry", "billing-2019", "old-billing-export");
  search.nothingMoved();
});

test("sources release in order, whichever host answers first", async () => {
  const agents = scriptedSource("agents");
  const workspaces = scriptedSource("workspaces", { holds: ["billing-retry"] });
  const search = openSearch(agents, workspaces);
  search.type("bil");

  await workspaces.hostAnswers("billing-2019");
  search.shows("billing-retry"); // held behind agents

  await agents.hostAnswers("billing chat");
  await agents.hostFinishes();
  search.shows("billing-retry", "billing chat", "billing-2019");
});

test("a source whose hosts change is asked the same query again and keeps its rows", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");
  await archive.hostAnswers("billing-2019");

  await archive.changes();

  expect(archive.asked()).toEqual(["bil", "bil"]);
  search.shows("billing-retry", "billing-2019");
  await archive.hostAnswers("billing-2019", "billing-2020");
  search.shows("billing-retry", "billing-2019", "billing-2020");
  search.nothingMoved();
});

test("a list that landed stays landed while a changed source is asked again", async () => {
  const archive = scriptedSource("archive");
  const search = openSearch(archive);
  search.type("bil");
  expect(search.hasLanded()).toBe(false);
  await archive.hostAnswers("billing-2019");
  await archive.hostFinishes();
  expect(search.hasLanded()).toBe(true);

  await archive.changes();

  expect(search.isSearching()).toBe(true);
  expect(search.hasLanded()).toBe(true);
  search.type("rec");
  expect(search.hasLanded()).toBe(false);
});

test("an older page that failed is asked again on the next scroll, below the rows shown", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");
  await archive.hostAnswers("billing-2019");
  await archive.hostFinishes();
  search.scrollToEnd();
  await archive.olderPageFails("Host disconnected");
  expect(search.failed()).toEqual(["archive"]);

  search.scrollToEnd();
  await archive.lastOlderPage("billing-2018");

  search.shows("billing-retry", "billing-2019", "billing-2018");
  expect(search.failed()).toEqual([]);
  search.nothingMoved();
});

test("a failed source does not hold the ones after it", async () => {
  const agents = scriptedSource("agents");
  const workspaces = scriptedSource("workspaces");
  const search = openSearch(agents, workspaces);
  search.type("bil");
  await workspaces.hostAnswers("billing-2019");

  await agents.hostFails("Host disconnected");

  search.shows("billing-2019");
  expect(search.failed()).toEqual(["agents"]);
});

test("a row the host finds again is not placed twice and does not change", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");
  const height = search.layout("top-down").heightOf("billing-retry");

  await archive.hostAnswers("billing-retry"); // the host's fuller copy, three lines

  search.shows("billing-retry");
  expect(search.layout("top-down").heightOf("billing-retry")).toBe(height);
});

test("the next keystroke keeps late rows that still match and drops the rest", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");
  await archive.hostAnswers("billing-2019", "mobile-build");

  search.type("bill");

  search.shows("billing-retry", "billing-2019");
});

test("clearing the query lists afresh and carries no late row", async () => {
  const archive = scriptedSource("archive", { holds: ["receipts", "billing-retry"] });
  const search = openSearch(archive);
  search.type("bil");
  await archive.hostAnswers("billing-2019");

  search.type("");

  search.shows("receipts", "billing-retry");
});

test("fast typing asks the host once", async () => {
  const archive = scriptedSource("archive");
  const search = openSearch(archive);

  search.type("b");
  search.type("bi");
  search.type("bil");
  await search.wait(200);

  expect(archive.asked()).toEqual(["bil"]);
});

test("an answer to an abandoned query is ignored", async () => {
  const archive = scriptedSource("archive");
  const search = openSearch(archive);
  search.type("bil");
  await search.wait(200);
  search.type("rec");

  await archive.hostAnswers("billing-2019"); // for "bil"

  search.shows();
});

test("an unarchived workspace leaves and nothing else moves", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry", "billing-webhook"] });
  const search = openSearch(archive);
  search.type("bil");
  await archive.hostAnswers("billing-2019");

  archive.gone("billing-webhook");

  search.shows("billing-retry", "billing-2019");
});

test("a row reported gone is not placed again by a later reply", async () => {
  const archive = scriptedSource("archive");
  const search = openSearch(archive);
  search.type("bil");
  await search.wait(200);

  archive.gone("billing-2019");
  await archive.hostAnswers("billing-2019", "billing-2020");

  search.shows("billing-2020");
});

test("scrolling to the end pages older rows, one source at a time", async () => {
  const agents = scriptedSource("agents", { holds: ["chat-1"] });
  const workspaces = scriptedSource("workspaces", { holds: ["ws-1"] });
  const search = openSearch(agents, workspaces);
  search.type("");

  search.scrollToEnd();
  await agents.lastOlderPage("chat-0");
  search.scrollToEnd();
  await workspaces.olderPage("ws-0");

  search.shows("chat-1", "ws-1", "chat-0", "ws-0");
});

test("scrolling to the end pages only the sources it names", async () => {
  const agents = scriptedSource("agents", { holds: ["chat-1"] });
  const workspaces = scriptedSource("workspaces", { holds: ["ws-1"] });
  const search = openSearch(agents, workspaces);
  search.type("");

  search.scrollToEnd(["workspaces"]);
  await workspaces.olderPage("ws-0");

  search.shows("chat-1", "ws-1", "ws-0");
});

test("scrolling to the end while a host is searching pages after its answer", async () => {
  const agents = scriptedSource("agents");
  const search = openSearch(agents);
  search.type("bil");

  search.scrollToEnd();
  await agents.olderPage("billing-old");
  search.shows();

  await agents.hostAnswers("billing-new");
  await agents.hostFinishes();
  search.shows("billing-new", "billing-old");
});

test("on the phone a late row lands at the far end and the rows by the field stay", async () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry", "billing-webhook"] });
  const search = openSearch(archive);
  search.type("bil");
  const phone = search.layout("bottom-up");
  const before = phone.distanceFromField("billing-retry");

  await archive.hostAnswers("billing-2019");

  expect(phone.distanceFromField("billing-retry")).toBe(before);
  expect(phone.distanceFromField("billing-2019")).toBeGreaterThan(
    phone.distanceFromField("billing-webhook"),
  );
});

test("a transcript source composes with no session change", async () => {
  const workspaces = scriptedSource("workspaces", { holds: ["billing-retry"] });
  const transcripts = scriptedSource("transcripts"); // nothing in memory
  const search = openSearch(workspaces, transcripts);
  search.type("retry storm");

  await workspaces.hostFinishes();
  await transcripts.hostAnswers("billing-retry", "ops-oncall"); // found by what was said

  search.shows("billing-retry", "ops-oncall"); // the first is already placed
  search.nothingMoved();
});

test("nothing typed is not debounced and asks no host", () => {
  const archive = scriptedSource("archive", { holds: ["billing-retry", "receipts"] });
  const search = openSearch(archive);
  search.type("bil");

  search.type("");

  search.shows("billing-retry", "receipts");
  expect(search.isSearching()).toBe(false);
});

test("no schedule of answers moves a placed row", async () => {
  for (const seed of seeds(500)) {
    const run = randomSchedule(seed, {
      sources: 3,
      batches: 8,
      failures: true,
      gone: true,
      retypes: true,
    });
    await run.play(); // openSearch asserts after every snapshot
  }
});
