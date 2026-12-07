import { expect, it } from "vitest";
import {
  parseMarkdownSync,
  preloadMarkdownParser,
} from "react-native-enriched-markdown/src/web/parseMarkdown";
import { recognizeTextLinks } from "react-native-enriched-markdown/src/web/recognizeTextLinks";
import { prepareMarkdownSource } from "@/components/markdown/source";
import { largeMarkdownFixture } from "../../../e2e/fixtures/large-markdown";
import { splitMarkdownPreview } from "./chunks";
import { parseMarkdownPreviewDocument } from "./document";

function renderTree(text: string) {
  const prepared = prepareMarkdownSource(text);
  return recognizeTextLinks(
    parseMarkdownSync(prepared.render(), { hardSoftBreaks: true })!,
    prepared.linkRecognition.text,
    prepared.linkRecognition.inlineCode,
  );
}

function samples(run: () => void): number[] {
  run();
  return Array.from({ length: 21 }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  });
}

it("bounds initial parser work and preserves the real renderer tree", async () => {
  await preloadMarkdownParser();
  const body = parseMarkdownPreviewDocument(largeMarkdownFixture()).body;
  const chunks = splitMarkdownPreview(body)!;
  expect(chunks.flatMap((chunk) => renderTree(chunk.text).children ?? [])).toEqual(
    renderTree(body).children,
  );
  const initial = chunks.slice(0, 4);
  expect(initial.reduce((size, chunk) => size + chunk.text.length, 0)).toBeLessThan(
    body.length / 15,
  );
  const measurements = {
    runtime: process.version,
    codeUnits: body.length,
    chunkCount: chunks.length,
    initialChunks: initial.length,
    initialCodeUnits: initial.reduce((size, chunk) => size + chunk.text.length, 0),
    scanMs: samples(() => {
      splitMarkdownPreview(body);
    }),
    fullParserMs: samples(() => {
      renderTree(body);
    }),
    initialParserMs: samples(() => {
      initial.forEach((chunk) => renderTree(chunk.text));
    }),
  };
  console.log("MARKDOWN_PARSER_BENCHMARK", JSON.stringify(measurements));
}, 60_000);
