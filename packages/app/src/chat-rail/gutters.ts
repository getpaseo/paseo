import { SPACING } from "@/styles/theme";

export const CHAT_COLUMN_BASE_GUTTER = SPACING[4];

export function resolveChatColumnLeftGutter(outlineInset: number): number {
  return CHAT_COLUMN_BASE_GUTTER + outlineInset;
}

/**
 * Horizontal padding for a chat column in a pane of known width.
 *
 * When the chat outline reserves `outlineInset` on the left, a capped column matches
 * that inset on the right using only the horizontal slack left over after fitting
 * `contentMaxWidth`. Default and Wide stay centered while the pane has room, shift
 * smoothly away from the outline as the pane narrows, and fall back to the base gutter
 * on the right when uncapped (`Full`) or tight.
 */
export function resolveChatColumnGutters(input: {
  outlineInset: number;
  contentMaxWidth: number | undefined;
  paneWidth: number;
}): { paddingLeft: number; paddingRight: number } {
  const paddingLeft = resolveChatColumnLeftGutter(input.outlineInset);
  if (input.outlineInset === 0 || input.contentMaxWidth === undefined) {
    return { paddingLeft, paddingRight: CHAT_COLUMN_BASE_GUTTER };
  }
  const slack = input.paneWidth - paddingLeft - input.contentMaxWidth;
  const paddingRight = Math.min(paddingLeft, Math.max(CHAT_COLUMN_BASE_GUTTER, slack));
  return { paddingLeft, paddingRight };
}
