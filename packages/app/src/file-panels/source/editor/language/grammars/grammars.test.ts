import { highlightTree } from "@lezer/highlight";
import { LineTokenWriter } from "@getpaseo/highlight/rules";
import {
  darkHighlightColors,
  type HighlightStyle,
  type HighlightToken,
} from "@getpaseo/highlight/themes";
import { describe, expect, it, vi } from "vitest";
import { createCodeMirrorHighlightStyle } from "../../highlight-style";
import { getLanguageForFile } from "../index.web";

// The editor's own style, with each role's name standing in for its color.
const roleColors = Object.fromEntries(
  Object.keys(darkHighlightColors).map((role) => [role, role]),
) as Record<HighlightStyle, string>;
const editorStyle = createCodeMirrorHighlightStyle(roleColors);
/** The class the style gives each of its tags, in stylesheet order, and the role it paints. */
const painted = editorStyle.specs.map((spec) => ({
  className: editorStyle.style([spec.tag].flat()),
  role: spec.color as HighlightStyle,
}));

/** The role that wins on an element with these classes: the last matching rule, as in CSS. */
function roleOf(classes: string): HighlightStyle | null {
  const names = classes.split(" ");
  return painted.findLast(({ className }) => names.includes(className ?? ""))?.role ?? null;
}

function languageOf(filename: string) {
  const language = getLanguageForFile(filename);
  if (!language) throw new Error(`Missing language for ${filename}`);
  return language;
}

/** Each line as the editor paints it: runs of text with the Paseo role that colors them. */
function paint(code: string, filename: string): HighlightToken[][] {
  const writer = new LineTokenWriter(code, code.split("\n"));
  let written = 0;
  highlightTree(languageOf(filename).parser.parse(code), editorStyle, (from, to, classes) => {
    writer.write(written, from, null);
    writer.write(from, to, roleOf(classes));
    written = to;
  });
  writer.write(written, code.length, null);
  return writer.finish();
}

function styleOf(line: HighlightToken[], text: string) {
  return line.find((token) => token.text === text)?.style;
}

describe("C#", () => {
  it("paints a class and its string", () => {
    const result = paint('class Greeter {\n    string message = "hello";\n}', "test.cs");

    expect(styleOf(result[0], "class")).toBe("keyword");
    expect(result[1].find((token) => token.text.includes("hello"))?.style).toBe("string");
  });
});

describe("Nix", () => {
  it("paints a let binding", () => {
    const [line] = paint('let message = "hello"; in message', "default.nix");

    expect(styleOf(line, "let")).toBe("keyword");
    expect(line.find((token) => token.text.includes("hello"))?.style).toBe("string");
  });
});

describe("Svelte", () => {
  it("paints script, markup, and style", () => {
    const code = [
      '<script lang="ts">',
      "  let count: number = 1;",
      "</script>",
      "",
      "{#if count > 0}",
      '  <span class="badge">{count}</span>',
      "{/if}",
      "",
      "<style>",
      "  .badge {",
      "    color: red;",
      "  }",
      "</style>",
    ].join("\n");
    const result = paint(code, "Counter.svelte");

    expect(styleOf(result[1], "let")).toBe("keyword");
    expect(styleOf(result[1], "number")).toBe("type");

    expect(styleOf(result[4], "if")).toBe("keyword");
    expect(styleOf(result[4], "count")).toBe("variable");

    expect(styleOf(result[5], "span")).toBe("tag");
    expect(styleOf(result[5], "class")).toBe("attribute");
    expect(styleOf(result[5], "count")).toBe("variable");

    expect(styleOf(result[9], "badge")).toBe("class");
    expect(styleOf(result[10], "color")).toBe("property");
  });
});

describe("Astro", () => {
  it("paints frontmatter, markup, and style", () => {
    const code = `---
const title = "Hello";
---
<main class="page">
  <h1>{title}</h1>
</main>
<style>
  .page { color: red; }
</style>`;

    expect(paint(code, "Page.astro").flat()).toEqual(
      expect.arrayContaining([
        { text: "const", style: "keyword" },
        { text: '"Hello"', style: "string" },
        { text: "main", style: "tag" },
        { text: "class", style: "attribute" },
        { text: "title", style: "variable" },
        { text: "page", style: "class" },
        { text: "color", style: "property" },
      ]),
    );
  });

  it("parses markup containing only an empty expression", () => {
    const code = "<p>{}</p>";

    const tokens = paint(code, "Empty.astro").flat();

    expect(tokens.map((token) => token.text).join("")).toBe(code);
    expect(tokens).toContainEqual({ text: "p", style: "tag" });
  });

  it.each([
    "<p>{title} {} {title}</p>",
    '<p class="{} {title}">{title}</p>',
    "<p class={} title={title}>{title}</p>",
  ])("keeps painting around an empty expression: %s", (markup) => {
    const code = `---\nconst title = "Hello";\n---\n${markup}\n<style>.page { color: red; }</style>`;

    const tokens = paint(code, "Empty.astro").flat();

    expect(tokens).toContainEqual({ text: "const", style: "keyword" });
    expect(tokens).toContainEqual({ text: "p", style: "tag" });
    expect(tokens).toContainEqual({ text: "color", style: "property" });
    expect(tokens).toContainEqual({ text: "title", style: "variable" });
  });

  it("keeps an expression open through nested template strings", () => {
    expect(paint("<p>{`a ${`}`} b`}</p>", "Nested.astro").flat()).toEqual(
      expect.arrayContaining([
        { text: "`}`", style: "string" },
        { text: " b`", style: "string" },
      ]),
    );
  });
});

describe("Vue", () => {
  it("paints script, template, and style", () => {
    const code = [
      '<script lang="ts">',
      "  let count: number = 1;",
      "</script>",
      "",
      "<template>",
      '  <p v-if="count > 0" :class="badge">{{ { count: 1 } }}</p>',
      "  <span>{{ 'a}}b' }} {{ { inner: 2 }}}</span>",
      "</template>",
      "",
      "<style>",
      "  .badge {",
      "    color: red;",
      "  }",
      "</style>",
    ].join("\n");

    expect(paint(code, "Counter.vue").flat()).toEqual(
      expect.arrayContaining([
        { text: "let", style: "keyword" },
        { text: "number", style: "type" },
        { text: "template", style: "tag" },
        { text: "v-if", style: "attribute" },
        { text: "count", style: "definition" },
        { text: "1", style: "number" },
        { text: "'a}}b'", style: "string" },
        { text: "inner", style: "definition" },
        { text: "2", style: "number" },
        { text: "badge", style: "class" },
        { text: "color", style: "property" },
      ]),
    );
  });

  it("parses an empty interpolation", () => {
    const code = ["<template>", "  <p>{{}} {{ count }}</p>", "</template>"].join("\n");

    expect(paint(code, "Empty.vue").flat()).toEqual(
      expect.arrayContaining([
        { text: "template", style: "tag" },
        { text: "count", style: "variable" },
      ]),
    );
  });

  it("paints quoted directive values as code", () => {
    const code = "<template><p v-if=\"count > 0\" :class='badge'>x</p></template>";

    const tokens = paint(code, "Directive.vue").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "count", style: "variable" },
        { text: "0", style: "number" },
        { text: "badge", style: "variable" },
      ]),
    );
    expect(tokens).not.toContainEqual({ text: '"count > 0"', style: "string" });
  });

  it("keeps an interpolation open through nested template strings", () => {
    const code = "<template><p>{{ `a ${`}}`} b` }}</p></template>";

    expect(paint(code, "Nested.vue").flat()).toEqual(
      expect.arrayContaining([
        { text: "`}}`", style: "string" },
        { text: " b`", style: "string" },
      ]),
    );
  });
});

describe("Terraform", () => {
  it("paints blocks, labels, attributes, and values", () => {
    const code = [
      "# The web server",
      'resource "aws_instance" "web" {',
      "  count   = 2",
      "  enabled = true",
      '  tags    = merge(var.labels, { Name = "web" })',
      "}",
    ].join("\n");
    const result = paint(code, "main.tf");

    expect(result[0][0]).toEqual({ text: "# The web server", style: "comment" });
    expect(styleOf(result[1], "resource")).toBe("type");
    expect(styleOf(result[1], '"aws_instance"')).toBe("string");
    expect(styleOf(result[1], '"web"')).toBe("string");
    expect(styleOf(result[2], "count")).toBe("definition");
    expect(styleOf(result[2], "2")).toBe("number");
    expect(styleOf(result[3], "true")).toBe("literal");
    expect(styleOf(result[4], "merge")).toBe("function");
    expect(styleOf(result[4], "var")).toBe("variable");
    expect(styleOf(result[4], "labels")).toBe("property");
  });

  it("paints expressions interpolated inside strings", () => {
    const [line] = paint('name = "app-${var.env}-web"', "main.tf");

    expect(line.map((token) => [token.text, token.style])).toEqual([
      ["name", "definition"],
      [" ", null],
      ["=", "operator"],
      [" ", null],
      ['"app-', "string"],
      ["${", "punctuation"],
      ["var", "variable"],
      [".", "operator"],
      ["env", "property"],
      ["}", "punctuation"],
      ['-web"', "string"],
    ]);
  });

  it("paints heredoc bodies as strings and resumes after the terminator", () => {
    const code = ["policy = <<-EOT", '  { "Version": "2012" }', "  EOT", "retries = 3"].join("\n");
    const result = paint(code, "main.tf");

    expect(styleOf(result[0], "EOT")).toBe("keyword");
    expect(result[1].map((token) => token.style)).toEqual(["string"]);
    expect(styleOf(result[3], "retries")).toBe("definition");
    expect(styleOf(result[3], "3")).toBe("number");
  });

  it("ends a heredoc with a Unicode delimiter", () => {
    const result = paint("x = <<ÉOF\nfoo\nÉOF\ny = 1", "main.tf");

    expect(styleOf(result[3], "y")).toBe("definition");
    expect(styleOf(result[3], "1")).toBe("number");
  });

  it.each([
    ['x = "$$${var.name}"', "$"],
    ['x = "%%%{ if true }"', "%"],
  ])("keeps escaped template text in %s as a string", (code) => {
    const [line] = paint(code, "main.tf");

    expect(line[line.length - 1]).toEqual({ text: code.slice(4), style: "string" });
  });

  it("parses a real configuration without error nodes", () => {
    const code = [
      "terraform {",
      '  required_version = ">= 1.5"',
      '  backend "s3" {}',
      "}",
      "",
      'variable "subnets" {',
      "  type    = map(object({ cidr = string }))",
      "  default = {}",
      "}",
      "",
      "locals {",
      "  names = [for key, subnet in var.subnets : upper(key) if subnet.cidr != null]",
      '  first = length(local.names) > 0 ? local.names[0] : "none"',
      "  arns  = aws_instance.web[*].arn",
      "  /* block comment */",
      "  path  = provider::time::rfc3339_parse(timestamp()) // trailing",
      "}",
      "",
      'data "aws_iam_policy_document" "assume" {',
      '  dynamic "statement" {',
      "    for_each = var.subnets",
      "    content {",
      '      sid = "${statement.key}-%{ if statement.value.cidr != "" }set%{ else }unset%{ endif }"',
      "    }",
      "  }",
      "}",
      "",
      'output "script" {',
      "  value = <<EOT",
      "#!/bin/sh",
      "echo ${local.first}",
      "EOT",
      "}",
    ].join("\n");

    const errors: number[] = [];
    languageOf("main.tf")
      .parser.parse(code)
      .iterate({
        enter(node) {
          if (node.type.isError) errors.push(node.from);
        },
      });

    expect(errors.map((from) => code.slice(from, from + 30))).toEqual([]);
  });
});

// Each language read by a CodeMirror 5 mode, with one token that only its own mode reads this way.
describe("streaming modes", () => {
  it.each<[string, string, string, HighlightStyle]>([
    ["build.sh", 'export MESSAGE="hello"', "export", "keyword"],
    ["Dockerfile", "FROM alpine", "FROM", "keyword"],
    ["greeter.rb", "def greet(name)", "def", "keyword"],
    ["test.swift", "struct Greeter {}", "struct", "keyword"],
    ["test.dart", "final x = 1;", "final", "keyword"],
    ["test.kt", "val message = 1", "val", "keyword"],
    ["Main.scala", "object Main", "object", "keyword"],
    ["query.sql", "SELECT id FROM users", "SELECT", "keyword"],
    ["script.lua", "local x = 1", "local", "keyword"],
    ["schema.proto", "message User {}", "message", "keyword"],
    ["deploy.ps1", "function Get-Name {}", "function", "keyword"],
    ["build.gradle", "def version = 1", "def", "keyword"],
    ["toolchain.cmake", "project(Paseo)", "project", "definition"],
    ["config.ini", "[database]", "[database]", "heading"],
    ["analysis.r", "f <- function(x) x", "<-", "operator"],
    ["script.pl", "use strict;", "use", "keyword"],
    ["paper.tex", "\\documentclass{article}", "\\documentclass", "tag"],
    ["config.toml", "port = 8080", "port", "property"],
  ])("paints %s", (filename, code, text, role) => {
    expect(paint(code, filename).flat()).toContainEqual({ text, style: role });
  });

  it("paints a diff's changed lines, trailing whitespace included, without warnings", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const [, deleted, added] = paint(" \n-old = 1  \n+new = 2  ", "changes.diff");

      expect(deleted).toEqual([{ text: "-old = 1  ", style: "diffDeletion" }]);
      expect(added).toEqual([{ text: "+new = 2  ", style: "diffAddition" }]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
