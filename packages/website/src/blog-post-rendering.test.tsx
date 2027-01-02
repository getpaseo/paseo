import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Locale, localizePath } from "~/i18n";
import { getPost, getPosts } from "~/posts";
import { BlogMarkdown } from "~/routes/{-$locale}/blog/$";

function renderBlogMarkdown(markdown: string, locale: Locale = "en"): string {
  return renderToStaticMarkup(<BlogMarkdown locale={locale}>{markdown}</BlogMarkdown>);
}

function extractLinks(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&"));
}

describe("blog markdown rendering", () => {
  it("renders double-tilde strikethrough without turning single tildes into strikethrough", () => {
    const html = renderBlogMarkdown(
      "## Paseo ~~Hub~~ Cloud\n\nValues: ~38,000 and ~35,000 and ~2 million and ~10~.",
    );

    expect(html).toContain("<h2>Paseo <del>Hub</del> Cloud</h2>");
    expect(html).toContain("~38,000");
    expect(html).toContain("~35,000");
    expect(html).toContain("~2 million");
    expect(html).toContain("~10~");
    expect(html.match(/<del>/g)).toHaveLength(1);
  });

  it("publishes first-year-of-paseo in English and Simplified Chinese with matching links", () => {
    const english = getPost("first-year-of-paseo", "en");
    const chinese = getPost("first-year-of-paseo", "zh-CN");

    expect(english?.locale).toBe("en");
    expect(chinese?.locale).toBe("zh-CN");
    expect(english?.frontmatter.draft).toBe(false);
    expect(english?.frontmatter.date).toBe("2026-12-29");
    expect(chinese?.frontmatter.date).toBe("2026-12-29");
    expect(getPosts("en").some((post) => post.slug === "first-year-of-paseo")).toBe(true);
    expect(getPosts("zh-CN").some((post) => post.slug === "first-year-of-paseo")).toBe(true);

    const englishHtml = renderBlogMarkdown(english!.content, "en");
    const chineseHtml = renderBlogMarkdown(chinese!.content, "zh-CN");

    expect(englishHtml).toContain("<h2>Paseo <del>Hub</del> Cloud</h2>");
    expect(chineseHtml).toContain("<h2>Paseo <del>Hub</del> Cloud</h2>");
    expect(englishHtml.match(/<del>/g)).toHaveLength(1);
    expect(chineseHtml.match(/<del>/g)).toHaveLength(1);

    expect(englishHtml).toContain("~38,000");
    expect(englishHtml).toContain("~35,000");
    expect(englishHtml).toContain("~2 million");
    expect(chineseHtml).toContain("~38,000");
    expect(chineseHtml).toContain("~35,000");
    expect(chineseHtml).toContain("~200 万");

    const englishLinks = extractLinks(englishHtml);
    const chineseLinks = extractLinks(chineseHtml);
    expect(chineseLinks).toEqual(englishLinks.map((url) => localizePath(url, "zh-CN")));
    expect(
      englishLinks.filter((url) =>
        url.includes("?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor"),
      ),
    ).toHaveLength(5);
  });
});
