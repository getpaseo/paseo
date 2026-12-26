import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import { importProjectIconFromUrl } from "./import-project-icon";

const IMAGE = new Uint8Array([1, 2, 3, 4]);

function response(body: BodyInit, contentType: string): Response {
  return new Response(body, { headers: { "content-type": contentType } });
}

describe("project icon URL import", () => {
  it("turns a direct image URL into an upload payload", async () => {
    const source = await importProjectIconFromUrl("https://example.com/icon.png", async () =>
      response(IMAGE.buffer, "image/png"),
    );

    expect(source).toEqual({
      type: "upload",
      data: Buffer.from(IMAGE).toString("base64"),
    });
  });

  it("fetches a website icon on the client and returns an upload payload", async () => {
    const requested: string[] = [];
    const source = await importProjectIconFromUrl("https://example.com", async (input) => {
      const url = input.toString();
      requested.push(url);
      if (url === "https://example.com/") {
        return response('<link rel="icon" href="/brand.png">', "text/html");
      }
      return response(IMAGE.buffer, "image/png");
    });

    expect(requested).toEqual(["https://example.com/", "https://example.com/brand.png"]);
    expect(source.type).toBe("upload");
  });

  it("prefers non-ICO icons over .ico links declared earlier in the page", async () => {
    const requested: string[] = [];
    const source = await importProjectIconFromUrl("https://example.com", async (input) => {
      const url = input.toString();
      requested.push(url);
      if (url === "https://example.com/") {
        return response(
          [
            '<link rel="icon" type="image/x-icon" href="/favicon.ico">',
            '<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2">',
            '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
          ].join(""),
          "text/html",
        );
      }
      return response(IMAGE.buffer, "image/png");
    });

    expect(requested).toEqual(["https://example.com/", "https://example.com/apple-touch-icon.png"]);
    expect(source.type).toBe("upload");
  });

  it("falls back to declared .ico links when preferred icons fail", async () => {
    const requested: string[] = [];
    const source = await importProjectIconFromUrl("https://example.com", async (input) => {
      const url = input.toString();
      requested.push(url);
      if (url === "https://example.com/") {
        return response(
          [
            '<link rel="icon" href="/custom.ico?v=1">',
            '<link rel="apple-touch-icon" href="/missing.png">',
          ].join(""),
          "text/html",
        );
      }
      if (url === "https://example.com/missing.png") {
        return new Response("not found", { status: 404 });
      }
      return response(IMAGE.buffer, "image/x-icon");
    });

    expect(requested).toEqual([
      "https://example.com/",
      "https://example.com/missing.png",
      "https://example.com/custom.ico?v=1",
    ]);
    expect(source.type).toBe("upload");
  });

  it("skips preferred icons in formats the daemon rejects and falls back to .ico", async () => {
    const requested: string[] = [];
    const source = await importProjectIconFromUrl("https://example.com", async (input) => {
      const url = input.toString();
      requested.push(url);
      if (url === "https://example.com/") {
        return response(
          [
            '<link rel="icon" type="image/x-icon" href="/favicon.ico">',
            '<link rel="icon" type="image/avif" href="/icon.avif">',
          ].join(""),
          "text/html",
        );
      }
      if (url.endsWith(".avif")) return response(IMAGE.buffer, "image/avif");
      return response(IMAGE.buffer, "image/x-icon");
    });

    expect(requested).toEqual([
      "https://example.com/",
      "https://example.com/icon.avif",
      "https://example.com/favicon.ico",
    ]);
    expect(source.type).toBe("upload");
  });

  it("keeps icons served with alternate PNG and JPEG content types", async () => {
    for (const type of ["image/x-png", "image/jpg", "image/pjpeg"]) {
      const requested: string[] = [];
      await importProjectIconFromUrl("https://example.com", async (input) => {
        const url = input.toString();
        requested.push(url);
        if (url === "https://example.com/") {
          return response('<link rel="icon" href="/icon.img">', "text/html");
        }
        return response(IMAGE.buffer, type);
      });
      expect(requested).toEqual(["https://example.com/", "https://example.com/icon.img"]);
    }
  });

  it("rejects non-HTTP URLs without fetching", async () => {
    let fetched = false;

    await expect(
      importProjectIconFromUrl("file:///etc/passwd", async () => {
        fetched = true;
        return response(IMAGE.buffer, "image/png");
      }),
    ).rejects.toThrow("URL must use HTTP or HTTPS without credentials");
    expect(fetched).toBe(false);
  });
});
