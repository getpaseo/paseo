/** Synthetic public reading material; no workspace or user data. */
export function largeMarkdownFixture(): string {
  const paragraph =
    "A preview should stay responsive while reading long documents, following links, and reviewing tables. ".repeat(
      12,
    );
  return (
    "---\ntitle: Long document\nversion: 1\n---\n\n" +
    Array.from({ length: 450 }, (_, index) =>
      [
        `# Section ${index}`,
        "",
        paragraph,
        "",
        ...(index % 30 === 0
          ? [
              "Use `Promise<string>`, `<View>` and `[Foo]::bar`; see <https://example.com/guide>.",
              "",
            ]
          : []),
        `[Reference ${index}](https://example.com/section/${index})`,
        "",
        ...(index < 100
          ? [
              "| Item | Value |",
              "| --- | --- |",
              `| Row ${index} | ${index % 10 === 0 ? "Ready<br>Complete" : "Ready"} |`,
              "| Next | Complete |",
              "",
            ]
          : []),
        ...(index % 20 === 0
          ? ["```text", "A fenced sample", "", "# This is code", "```", ""]
          : []),
        "- A complete list item",
        "  with a continuation.",
        "",
      ].join("\n"),
    ).join("\n")
  );
}
