import type { ServerResponse } from "node:http";

/**
 * The sign-in pages a browser sees. They are plain HTML without scripts. The CSP leaves out
 * form-action on purpose: browsers apply it to the redirect that follows a form post, which
 * would block the hand-off back to the app.
 */
const CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
export const WAITING_PAGE_REFRESH_SECONDS = 2;

export function setPageSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex; min-height: 100vh; align-items: center; justify-content: center;
    background: Canvas; color: CanvasText; }
  main { width: min(420px, calc(100vw - 32px)); padding: 24px; border-radius: 12px;
    border: 1px solid color-mix(in srgb, CanvasText 14%, transparent); }
  h1 { font-size: 18px; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  .muted { opacity: 0.7; font-size: 13px; }
  .code { font: 600 28px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.08em; margin: 16px 0; }
  .error { color: #d33; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0 0 12px; }
  dt { opacity: 0.7; }
  dd { margin: 0; overflow-wrap: anywhere; }
  input { font: inherit; padding: 8px; width: 100%; box-sizing: border-box; margin: 0 0 12px;
    text-transform: uppercase; letter-spacing: 0.08em; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; cursor: pointer; }
  a { color: inherit; }
`;

function page(options: { title: string; body: string; refreshSeconds?: number }): string {
  const refresh =
    options.refreshSeconds !== undefined
      ? `<meta http-equiv="refresh" content="${options.refreshSeconds}">`
      : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
${refresh}
<title>${escapeHtml(options.title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${options.body}</main></body>
</html>`;
}

export function sendPage(res: ServerResponse, status: number, html: string): void {
  setPageSecurityHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(html);
}

export function errorPage(title: string, message: string): string {
  return page({
    title,
    body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`,
  });
}

export interface WaitingPageInput {
  clientName: string;
  redirectHost: string;
  verificationCode: string;
  codePath: string;
}

export function waitingPage(input: WaitingPageInput): string {
  return page({
    title: "Approve in Paseo",
    refreshSeconds: WAITING_PAGE_REFRESH_SECONDS,
    body: `<h1>Approve this sign-in in Paseo</h1>
<p>Open Paseo on any device connected to this computer. Check that it shows the same code.</p>
<p class="code">${escapeHtml(input.verificationCode)}</p>
<dl>
<dt>App</dt><dd>${escapeHtml(input.clientName)}</dd>
<dt>Returns to</dt><dd>${escapeHtml(input.redirectHost)}</dd>
</dl>
<p class="muted">This page continues on its own after you approve.</p>
<p class="muted">Have an approval code? <a href="${escapeHtml(input.codePath)}">Enter an approval code</a></p>`,
  });
}

export interface CodePageInput {
  clientName: string;
  redirectHost: string;
  formPath: string;
  waitingPath: string;
  /** Why the browser landed here instead of waiting for the owner. */
  notice: string | null;
  error: string | null;
}

export function codePage(input: CodePageInput): string {
  const notice = input.notice ? `<p>${escapeHtml(input.notice)}</p>` : "";
  const error = input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : "";
  return page({
    title: "Enter an approval code",
    body: `<h1>Enter an approval code</h1>
${notice}<p>Create a code in Paseo under Settings, MCP Server.</p>
<dl>
<dt>App</dt><dd>${escapeHtml(input.clientName)}</dd>
<dt>Returns to</dt><dd>${escapeHtml(input.redirectHost)}</dd>
</dl>
${error}
<form method="post" action="${escapeHtml(input.formPath)}">
<input name="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"
  maxlength="32" placeholder="XXXXX-XXXXX" required autofocus aria-label="Approval code">
<button type="submit">Approve</button>
</form>
<p class="muted"><a href="${escapeHtml(input.waitingPath)}">Approve in Paseo instead</a></p>`,
  });
}
