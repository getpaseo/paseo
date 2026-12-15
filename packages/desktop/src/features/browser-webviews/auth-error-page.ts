// Chrome draws its own error page when a 4xx or 5xx response has no body. An embedded
// webview does not, so a cancelled sign-in left a blank tab. This fills that gap.

const SCRIPT_MARKER = "paseo-http-error-page";

export function shouldShowHttpErrorPage(input: { httpResponseCode: number }): boolean {
  return input.httpResponseCode === 401;
}

/**
 * Builds a script that replaces an empty page with an error page. It does nothing when the
 * server sent its own content, so a site's own 401 page still shows. The page keeps its URL,
 * so Reload asks for credentials again.
 */
export function buildHttpErrorPageScript(input: {
  url: string;
  httpResponseCode: number;
  statusText: string;
}): string {
  // Values go in as JSON and are set through textContent, so nothing here is parsed as HTML.
  const data = JSON.stringify({
    marker: SCRIPT_MARKER,
    host: safeHost(input.url),
    code: input.httpResponseCode,
    statusText: input.statusText,
  });
  return `(() => {
  const data = ${data};
  const body = document.body;
  const hasContent = !body || body.children.length > 0 || body.innerText.trim() !== "";
  if (hasContent || document.documentElement.dataset.paseoErrorPage) return false;
  document.documentElement.dataset.paseoErrorPage = "true";
  const style = document.createElement("style");
  style.textContent = [
    ":root { color-scheme: light dark; }",
    "body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font: 14px system-ui, sans-serif; }",
    "main { max-width: 460px; padding: 24px; }",
    "h1 { font-size: 20px; font-weight: 500; margin: 0 0 8px; }",
    "p { margin: 0 0 12px; opacity: 0.7; line-height: 1.5; }",
    "code { font-size: 12px; opacity: 0.6; }",
    "button { margin-top: 8px; padding: 6px 16px; font: inherit; cursor: pointer; }",
  ].join("\\n");
  const main = document.createElement("main");
  const title = document.createElement("h1");
  title.textContent = "This page requires a sign-in";
  const detail = document.createElement("p");
  detail.textContent = data.host + " did not accept your credentials, or you cancelled the sign-in.";
  const code = document.createElement("code");
  code.textContent = "HTTP ERROR " + data.code + (data.statusText ? " " + data.statusText : "");
  const reload = document.createElement("button");
  reload.textContent = "Reload";
  reload.addEventListener("click", () => location.reload());
  main.append(title, detail, code, document.createElement("br"), reload);
  document.head.append(style);
  document.body.replaceChildren(main);
  return true;
})()`;
}

function safeHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
