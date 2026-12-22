import { expect, type Page } from "@playwright/test";
import { withDirectoryPlugin } from "./plugin-timeline";
import { visibleTestId } from "./plugin-sidebar-items";
import { leaveSettings, openSidebarNavSettings } from "./sidebar-nav-settings";

export const PROMPT_INDEX_PLUGIN_ID = "prompt-index-e2e";
const PROMPT_INDEX_VIEW_TITLE = "Prompt index";

// A sidebar view that lists the first active agent's prompts from its own timeline read and opens
// the agent at the one the user presses. It keeps listing that agent after the user leaves it, and
// offers another workspace, so a test can jump into a chat that is not on screen.
const PROMPT_INDEX_CLIENT_SOURCE = `import React, { useEffect, useState } from "react";
import { usePaseo, useWorkspaces } from "@getpaseo/plugin/client";
import { Pressable, ScrollView, Text } from "react-native";

async function readPrompts(agent) {
  const prompts = [];
  let page = await agent.timeline.refetch({ direction: "tail", limit: 100 });
  for (;;) {
    for (const entry of page.entries) {
      if (entry.item.type === "user_message") {
        prompts.push({ seq: entry.seqStart, text: entry.item.text });
      }
    }
    if (!page.hasOlder || !page.startCursor) break;
    page = await agent.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 100 });
  }
  return prompts.sort((a, b) => a.seq - b.seq);
}

function PromptIndex({ active, navigation, theme }) {
  const paseo = usePaseo();
  const [agent, setAgent] = useState(null);
  const [prompts, setPrompts] = useState([]);
  const workspaces = useWorkspaces();
  const elsewhere = workspaces.find((ref) => ref.key !== active.workspace?.key);
  useEffect(() => {
    if (!agent && active.agent) setAgent(active.agent);
  }, [active.agent, agent]);
  useEffect(() => {
    if (!agent) return undefined;
    let live = true;
    void readPrompts(paseo.agents.ref(agent)).then((found) => {
      if (live) setPrompts(found);
    });
    return () => {
      live = false;
    };
  }, [agent, paseo]);
  return (
    <ScrollView testID="prompt-index-view">
      {elsewhere ? (
        <Pressable accessibilityRole="button" onPress={() => navigation.openWorkspace(elsewhere)}>
          <Text style={{ color: theme.colors.foreground, padding: 6 }}>Open another workspace</Text>
        </Pressable>
      ) : null}
      {prompts.map((prompt) => (
        <Pressable
          key={prompt.seq}
          accessibilityRole="button"
          accessibilityLabel={"Jump to " + prompt.text}
          onPress={() => navigation.openAgent(agent, { seq: prompt.seq })}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 16, padding: 6 }}>
            {prompt.text}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

export default function contribute(client) {
  return client.addSidebarView({ id: "prompts", title: "${PROMPT_INDEX_VIEW_TITLE}", Component: PromptIndex });
}`;

export async function withPromptIndexPlugin(run: () => Promise<void>): Promise<void> {
  await withDirectoryPlugin({
    pluginId: PROMPT_INDEX_PLUGIN_ID,
    source: PROMPT_INDEX_CLIENT_SOURCE,
    run,
  });
}

export async function selectPromptIndexSidebarView(page: Page): Promise<void> {
  await openSidebarNavSettings(page);
  await page.getByRole("button", { name: /^View:/ }).click();
  await page.getByRole("menuitem", { name: PROMPT_INDEX_VIEW_TITLE, exact: true }).click();
  await expect(
    page.getByRole("button", { name: `View: ${PROMPT_INDEX_VIEW_TITLE}`, exact: true }),
  ).toBeVisible();
  await leaveSettings(page);
  await expect(visibleTestId(page, "prompt-index-view")).toBeVisible();
}

export async function jumpWithPromptIndex(page: Page, prompt: string): Promise<void> {
  await visibleTestId(page, "prompt-index-view")
    .getByRole("button", { name: `Jump to ${prompt}`, exact: true })
    .click();
}

export async function openAnotherWorkspaceWithPromptIndex(page: Page): Promise<void> {
  await visibleTestId(page, "prompt-index-view")
    .getByRole("button", { name: "Open another workspace", exact: true })
    .click();
}

export async function expectWorkspaceRoute(page: Page, workspaceId: string): Promise<void> {
  await page.waitForURL((url) => url.pathname.includes(workspaceId));
}

export async function expectOneBoundedPromptJump(jumps: {
  requests(): Array<{ limit: number | null; mergeWindow: boolean }>;
}): Promise<void> {
  await expect.poll(() => jumps.requests()).toHaveLength(1);
  expect(jumps.requests()[0]).toMatchObject({ limit: 40, mergeWindow: true });
}
