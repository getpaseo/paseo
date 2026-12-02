import type { CDPSession, Page } from "@playwright/test";

/**
 * Drives Chromium's real IME pipeline over CDP: `compose` fires compositionstart/update and
 * composing input events in the focused field, `commit` ends the composition with
 * compositionend, the way confirming a candidate does.
 */
export interface Ime {
  compose(text: string): Promise<void>;
  commit(text: string): Promise<void>;
  /**
   * A key that acts on the open candidate. Chromium reports it with `isComposing: true`;
   * WebKit (Safari, iOS web) reports it with `isComposing: false` and `keyCode: 229`.
   */
  pressCandidateKey(key: "Enter" | "Escape", shape: "chromium" | "webkit"): Promise<void>;
}

export async function attachIme(page: Page): Promise<Ime> {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  return {
    async compose(text) {
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
    },
    async commit(text) {
      await cdp.send("Input.insertText", { text });
    },
    async pressCandidateKey(key, shape) {
      await page.evaluate(
        (candidateKey) => {
          const target = document.activeElement ?? document.body;
          target.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: candidateKey.key,
              code: candidateKey.key,
              bubbles: true,
              cancelable: true,
              ...(candidateKey.shape === "chromium" ? { isComposing: true } : { keyCode: 229 }),
            }),
          );
        },
        { key, shape },
      );
    },
  };
}
