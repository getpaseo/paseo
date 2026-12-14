import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocaleProvider } from "~/i18n";
import { handlePluginThumbnailRequest, pluginCardScreenshot } from "./thumbnails";
import { PluginCard } from "./plugin-card";
import type { Plugin } from "./registry";

const source = "https://cdn.jsdelivr.net/npm/paseo-example@1.2.3/preview.png";
const video = "https://cdn.jsdelivr.net/npm/paseo-example@1.2.3/demo.mp4";
const plugin: Plugin = {
  id: "acme/example",
  name: "Example",
  description: "An example",
  categories: ["themes"],
  author: { github: "acme" },
  repository: { url: "https://github.com/acme/example" },
  artifact: {
    kind: "npm",
    package: "paseo-example",
    version: "1.2.3",
    resolved: "https://registry.npmjs.org/example.tgz",
    integrity: "sha512-YWJj",
  },
  media: [source],
  submittedAt: "2026-10-03",
  reviewedAt: "2026-10-03",
  updatedAt: "2026-10-03",
  publishedAt: "2026-10-03",
  installs: 42,
};

const avatar = 'src="https://github.com/acme.png?size=80"';

/** Renders a card on a page at `path`, inside the router and language provider every page has. */
async function renderOnPage(card: ReactElement, path = "/"): Promise<string> {
  const rootRoute = createRootRoute();
  const localeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/{-$locale}",
    component: () => createElement(LocaleProvider, null, card),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([localeRoute]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToStaticMarkup(createElement(RouterProvider, { router }));
}

describe("plugin card thumbnails", () => {
  it("uses the first image in the plugin's media, skipping a leading video", async () => {
    const html = await renderOnPage(
      createElement(PluginCard, { plugin: { ...plugin, media: [video, source] } }),
    );
    expect(html).toContain(`/plugins/thumb/592/${encodeURIComponent(source)}?`);
    expect(html).not.toContain(encodeURIComponent(video));
  });

  it("shows the plugin tile when the media has no image", async () => {
    const html = await renderOnPage(
      createElement(PluginCard, { plugin: { ...plugin, media: [video] } }),
    );
    expect(html.match(/<img [^>]*>/g)).toEqual([expect.stringContaining(avatar)]);
    expect(html).not.toContain("<video");
    expect(html).toContain(">E</div>");
  });

  it("keeps a screenshot on an unsupported host visible at its original URL", async () => {
    const screenshot = "https://example.com/preview.png";
    const html = await renderOnPage(
      createElement(PluginCard, { plugin: { ...plugin, media: [screenshot] } }),
    );
    expect(html).toContain(`src="${screenshot}"`);
    expect(html).not.toContain("/plugins/thumb/");
  });

  it("shows the author's avatar and name beside the card detail", async () => {
    const html = await renderOnPage(createElement(PluginCard, { plugin }, "today"));
    expect(html).toContain(avatar);
    expect(html).toMatch(/>acme<\/span><span aria-hidden="true">·<\/span><span[^>]*>today<\/span>/);
  });

  it("renders a thumbnail instead of downloading the original screenshot", async () => {
    const html = await renderOnPage(createElement(PluginCard, { plugin }, "today"));
    expect(html).toContain(
      `src="/plugins/thumb/592/${encodeURIComponent(source)}?plugin=acme%2Fexample"`,
    );
    expect(html).toContain(
      `srcSet="/plugins/thumb/592/${encodeURIComponent(source)}?plugin=acme%2Fexample 1x, /plugins/thumb/1184/${encodeURIComponent(source)}?plugin=acme%2Fexample 2x"`,
    );
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('decoding="async"');
  });

  it("renders localized card thumbnails on non-English pages while keeping English default on /", async () => {
    const zhSource = "https://cdn.jsdelivr.net/npm/paseo-example@1.2.3/preview-zh-CN.png";
    const localized: Plugin = {
      ...plugin,
      translations: { "zh-CN": { media: [zhSource] } },
    };
    const enHtml = await renderOnPage(createElement(PluginCard, { plugin: localized }), "/");
    expect(enHtml).toContain(`/plugins/thumb/592/${encodeURIComponent(source)}?`);
    expect(enHtml).not.toContain(encodeURIComponent(zhSource));

    const zhHtml = await renderOnPage(createElement(PluginCard, { plugin: localized }), "/zh-CN");
    expect(zhHtml).toContain(`/plugins/thumb/592/${encodeURIComponent(zhSource)}?`);
    expect(zhHtml).not.toContain(encodeURIComponent(source));

    const videoOnlyLocalized: Plugin = {
      ...plugin,
      translations: { "zh-CN": { media: [video] } },
    };
    const fallbackHtml = await renderOnPage(
      createElement(PluginCard, { plugin: videoOnlyLocalized }),
      "/zh-CN",
    );
    expect(fallbackHtml).toContain(`/plugins/thumb/592/${encodeURIComponent(source)}?`);
  });
});

function thumbnailRequest(
  sourceUrl = source,
  width = 592,
  id = plugin.id,
  accept = "image/avif,image/webp",
) {
  return new Request(
    `https://paseo.sh/plugins/thumb/${width}/${encodeURIComponent(sourceUrl)}?plugin=${encodeURIComponent(id)}`,
    { headers: { accept } },
  );
}

function imageResponse(body: string, headers: Record<string, string> = {}) {
  return new Response(body, { headers: { "content-type": "image/png", ...headers } });
}

// A typed fetch dependency, returning real Responses without patching the global fetch.
function imageFetch(...responses: (Response | Error)[]) {
  const calls: { input: Parameters<typeof fetch>[0]; init: Parameters<typeof fetch>[1] }[] = [];
  const fetchImage: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected fetch");
    if (response instanceof Error) throw response;
    return response;
  };
  return { calls, fetchImage };
}

describe("thumbnail route", () => {
  it("sandboxes an SVG fallback when opened as a document on the website origin", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>';
    const upstream = imageFetch(
      new Response("unsupported", { status: 415 }),
      imageResponse(svg, { "content-type": "image/svg+xml" }),
    );
    const response = await handlePluginThumbnailRequest(
      thumbnailRequest(),
      [plugin],
      upstream.fetchImage,
    );
    expect(await response.text()).toBe(svg);
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    [592, source, "image/avif,image/webp", "avif"],
    [592, source, "image/avif;q=0,image/webp", "webp"],
    [592, source, "image/avif;q=0,image/webp;q=0", undefined],
    [
      1184,
      "https://raw.githubusercontent.com/acme/example/abc123/preview.png",
      "image/webp",
      "webp",
    ],
    [
      592,
      "https://github.com/acme/example/raw/0123456789abcdef0123456789abcdef01234567/assets/preview.png",
      "image/avif,image/webp",
      "avif",
    ],
    [592, source, "image/png,image/*;q=0.8", undefined],
  ] as const)(
    "transforms a registered screenshot at %s from %s for %s",
    async (width, screenshot, accept, format) => {
      const upstream = imageFetch(imageResponse("thumbnail"));
      const response = await handlePluginThumbnailRequest(
        thumbnailRequest(screenshot, width, plugin.id, accept),
        [{ ...plugin, media: [screenshot] }],
        upstream.fetchImage,
      );
      expect(upstream.calls).toEqual([
        {
          input: screenshot,
          init: {
            cf: { image: { width, fit: "scale-down", format, quality: 80 } },
          },
        },
      ]);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("thumbnail");
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("vary")).toBe("Accept");
    },
  );

  it.each([
    ["Cloudflare error", () => new Response("error 9401", { status: 403 })],
    [
      "non-image success",
      () => new Response("<html>unavailable</html>", { headers: { "content-type": "text/html" } }),
    ],
    ["Cf-Resized error", () => imageResponse("error", { "cf-resized": "err=9401" })],
    ["network exception", () => new Error("Transform unavailable")],
  ] as const)("proxies the original with immutable caching on %s", async (_, failure) => {
    const upstream = imageFetch(failure(), imageResponse("original"));
    const response = await handlePluginThumbnailRequest(
      thumbnailRequest(),
      [plugin],
      upstream.fetchImage,
    );
    expect(upstream.calls.map((call) => call.input)).toEqual([source, source]);
    expect(upstream.calls[1].init).toBeUndefined();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("original");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it.each([
    ["arbitrary width", thumbnailRequest(source, 593), [plugin], 400],
    ["unlisted source on allowed host", thumbnailRequest(source + "?different"), [plugin], 404],
    ["wrong plugin ID", thumbnailRequest(source, 592, "acme/other"), [plugin], 404],
    [
      "missing plugin ID",
      new Request(`https://paseo.sh/plugins/thumb/592/${encodeURIComponent(source)}`),
      [plugin],
      404,
    ],
    ["removed plugin", thumbnailRequest(), [], 404],
    ["listed video", thumbnailRequest(video), [{ ...plugin, media: [video, source] }], 404],
    ["malformed encoding", new Request("https://paseo.sh/plugins/thumb/592/%ZZ"), [plugin], 400],
    ["malformed URL", thumbnailRequest("not a URL"), [plugin], 400],
    ...[
      "https://example.com/preview.png",
      "https://cdn.jsdelivr.net.evil.test/preview.png",
      "http://cdn.jsdelivr.net/preview.png",
      "https://user:pass@cdn.jsdelivr.net/preview.png",
      "https://cdn.jsdelivr.net:8080/preview.png",
      "https://github.com/acme/example/blob/main/preview.png",
      "https://github.com/acme/example/releases/download/v1.0.0/preview.png",
      "https://github.com/acme/example/raw/main",
      "https://github.com/acme/example/raw/main/",
      "https://github.com/acme/example/raw/main//preview.png",
      "https://github.com/acme/example/raw/main/%2e%2e/releases/preview.png",
      "https://github.com/acme/example/raw/main/dir%2fpreview.png",
      "https://github.com/acme/example/raw/main/dir%5cpreview.png",
      "https://github.com/../acme/example/raw/main/preview.png",
      "https://github.com/acme/example/blob/%2e%2e/raw/main/preview.png",
      "https://github.com\\acme\\example\\raw\\main\\preview.png",
      "https://gist.github.com/acme/12345/raw/abc/preview.png",
      "https://github.com.evil.test/acme/example/raw/main/preview.png",
      "http://github.com/acme/example/raw/main/preview.png",
      "https://user:pass@github.com/acme/example/raw/main/preview.png",
      "https://github.com:8443/acme/example/raw/main/preview.png",
    ].map(
      (url) =>
        [
          "disallowed registered source",
          thumbnailRequest(url),
          [{ ...plugin, media: [url] }],
          400,
        ] satisfies [string, Request, Plugin[], number],
    ),
  ] satisfies [string, Request, Plugin[], number][])(
    "rejects %s without fetching an image",
    async (_, request, plugins, status) => {
      const upstream = imageFetch();
      const response = await handlePluginThumbnailRequest(
        request,
        [...plugins],
        upstream.fetchImage,
      );
      expect(response.status).toBe(status);
      expect(upstream.calls).toEqual([]);
      expect(response.headers.get("cache-control")).toBeNull();
    },
  );

  it.each([
    () => new Response("missing", { status: 404 }),
    () => new Response("<html>error</html>", { headers: { "content-type": "text/html" } }),
    () => new Error("Origin unavailable"),
  ])("does not cache a failed original for a year", async (failure) => {
    const upstream = imageFetch(new Response("transform error", { status: 502 }), failure());
    const response = await handlePluginThumbnailRequest(
      thumbnailRequest(),
      [plugin],
      upstream.fetchImage,
    );
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("round-trips screenshot URL punctuation through the card URL", async () => {
    const screenshot = source + "?name=a&other=b#preview";
    const upstream = imageFetch(imageResponse("thumbnail"));
    const request = new Request(
      "https://paseo.sh" + pluginCardScreenshot(plugin.id, screenshot).src,
    );
    const response = await handlePluginThumbnailRequest(
      request,
      [{ ...plugin, media: [screenshot] }],
      upstream.fetchImage,
    );
    expect(response.status).toBe(200);
    expect(upstream.calls[0].input).toBe(screenshot);
  });

  it("allows localized screenshot URLs while still rejecting unlisted URLs and disallowed hosts", async () => {
    const zhSource = "https://cdn.jsdelivr.net/npm/paseo-example@1.2.3/preview-zh-CN.png";
    const zhVideo = "https://cdn.jsdelivr.net/npm/paseo-example@1.2.3/demo-zh-CN.mp4";
    const localized: Plugin = {
      ...plugin,
      translations: { "zh-CN": { media: [zhSource, zhVideo] } },
    };

    const upstream = imageFetch(imageResponse("localized-thumbnail"));
    const allowedResponse = await handlePluginThumbnailRequest(
      thumbnailRequest(zhSource),
      [localized],
      upstream.fetchImage,
    );
    expect(allowedResponse.status).toBe(200);
    expect(await allowedResponse.text()).toBe("localized-thumbnail");

    const unlistedResponse = await handlePluginThumbnailRequest(
      thumbnailRequest(zhSource + "?unlisted=1"),
      [localized],
      imageFetch().fetchImage,
    );
    expect(unlistedResponse.status).toBe(404);

    const videoResponse = await handlePluginThumbnailRequest(
      thumbnailRequest(zhVideo),
      [localized],
      imageFetch().fetchImage,
    );
    expect(videoResponse.status).toBe(404);

    const badHostResponse = await handlePluginThumbnailRequest(
      thumbnailRequest("https://example.com/preview-zh-CN.png"),
      [
        {
          ...plugin,
          translations: { "zh-CN": { media: ["https://example.com/preview-zh-CN.png"] } },
        },
      ],
      imageFetch().fetchImage,
    );
    expect(badHostResponse.status).toBe(400);
  });

  it("emits thumbnail srcSet for github.com raw media URLs and rejects non-raw github.com URLs", () => {
    const rawUrl =
      "https://github.com/acme/example/raw/0123456789abcdef0123456789abcdef01234567/preview.png";
    expect(pluginCardScreenshot(plugin.id, rawUrl)).toEqual({
      src: `/plugins/thumb/592/${encodeURIComponent(rawUrl)}?plugin=acme%2Fexample`,
      srcSet: `/plugins/thumb/592/${encodeURIComponent(rawUrl)}?plugin=acme%2Fexample 1x, /plugins/thumb/1184/${encodeURIComponent(rawUrl)}?plugin=acme%2Fexample 2x`,
    });

    const blobUrl = "https://github.com/acme/example/blob/main/preview.png";
    expect(pluginCardScreenshot(plugin.id, blobUrl)).toEqual({ src: blobUrl });
  });
});
