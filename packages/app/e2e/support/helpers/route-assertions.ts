import { expect, type Page } from "@playwright/test";
import {
  WORKSPACE_PROMPT_PARAM,
  WORKSPACE_TAB_PARAM_KINDS,
} from "@/navigation/workspace-tab-params";

/** Params the web URL adds to a workspace route to name its focused tab and the prompt read in it. */
const WORKSPACE_TAB_URL_PARAMS = [...WORKSPACE_TAB_PARAM_KINDS, WORKSPACE_PROMPT_PARAM];

function dropParams(url: URL, names: readonly string[]): string {
  // delete() re-encodes the whole query, so only call it when there is a param to drop.
  if (names.some((name) => url.searchParams.has(name))) {
    for (const name of names) {
      url.searchParams.delete(name);
    }
  }
  return `${url.pathname}${url.search}`;
}

/** The path and query of a page URL, without the params that name the focused workspace tab. */
export function routeWithoutWorkspaceTab(pageUrl: string): string {
  return dropParams(new URL(pageUrl), WORKSPACE_TAB_URL_PARAMS);
}

/**
 * Asserts the app's path and query. The web URL also names the focused workspace tab
 * (`?agent=<id>`) and the prompt read in it (`&prompt=<seq>`). Each is ignored unless the
 * expected route names one.
 */
export async function expectAppRoute(
  page: Page,
  expectedRoute: string,
  options?: { timeout?: number },
): Promise<void> {
  const expected = new URL(expectedRoute, "http://localhost").searchParams;
  const ignored = [
    ...(WORKSPACE_TAB_PARAM_KINDS.some((kind) => expected.has(kind))
      ? []
      : WORKSPACE_TAB_PARAM_KINDS),
    ...(expected.has(WORKSPACE_PROMPT_PARAM) ? [] : [WORKSPACE_PROMPT_PARAM]),
  ];
  await expect
    .poll(() => dropParams(new URL(page.url()), ignored), { timeout: options?.timeout })
    .toBe(expectedRoute);
}
