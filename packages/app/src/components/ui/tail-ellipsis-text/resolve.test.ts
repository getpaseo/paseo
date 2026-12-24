import { describe, expect, it } from "vitest";
import { middleEllipsisCandidates, resolveTailEllipsis, tailEllipsisCandidates } from "./resolve";

const candidates = tailEllipsisCandidates("Ten second stream");
const candidateWidths = [34, 80];

describe("tail ellipsis", () => {
  it("cuts at word boundaries, so no whitespace sits before the ellipsis", () => {
    expect(candidates).toEqual(["Ten…", "Ten second…"]);
    expect(tailEllipsisCandidates("  GPT-5.1   Codex  ")).toEqual(["GPT-5.1…"]);
    expect(tailEllipsisCandidates("claude-opus-4-5")).toEqual([]);
  });

  it("shows the full text while it fits", () => {
    expect(
      resolveTailEllipsis({
        candidates,
        measurements: { boxWidth: 132, fullWidth: 132.3, candidateWidths },
      }),
    ).toEqual({ kind: "full" });
  });

  it("keeps the most words that fit with the ellipsis", () => {
    expect(
      resolveTailEllipsis({
        candidates,
        measurements: { boxWidth: 98, fullWidth: 132, candidateWidths },
      }),
    ).toEqual({ kind: "truncated", text: "Ten second…" });
    expect(
      resolveTailEllipsis({
        candidates,
        measurements: { boxWidth: 60, fullWidth: 132, candidateWidths },
      }),
    ).toEqual({ kind: "truncated", text: "Ten…" });
  });

  it("lets the platform cut inside a first word too long for the box", () => {
    expect(
      resolveTailEllipsis({
        candidates,
        measurements: { boxWidth: 20, fullWidth: 132, candidateWidths },
      }),
    ).toEqual({ kind: "clipped" });
    expect(
      resolveTailEllipsis({
        candidates: [],
        measurements: { boxWidth: 60, fullWidth: 132, candidateWidths: [] },
      }),
    ).toEqual({ kind: "clipped" });
  });

  it("decides nothing until the widths it needs are measured", () => {
    expect(resolveTailEllipsis({ candidates, measurements: { candidateWidths } })).toEqual({
      kind: "measuring",
    });
    expect(
      resolveTailEllipsis({
        candidates,
        measurements: { boxWidth: 98, fullWidth: 132, candidateWidths: [34] },
      }),
    ).toEqual({ kind: "measuring" });
  });
});

describe("middle ellipsis", () => {
  const pairing = "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)";
  const otherPairing = "Fusion (GPT-6.2 Astra High Thinking + Claude Opus 5.5 Medium)";

  it("keeps words at both ends and never leaves whitespace next to the ellipsis", () => {
    const middleCandidates = middleEllipsisCandidates(pairing);
    expect(middleCandidates).toContain("Fusion…Claude Haiku 5.5 Medium)");
    expect(middleCandidates).toContain("Fusion (GPT-6.2…Haiku 5.5 Medium)");
    expect(middleCandidates).toContain("Fusion (GPT-6.2 Astra High Thinking…Medium)");
    expect(middleCandidates.every((candidate) => !/…\s|\s…/.test(candidate))).toBe(true);
    expect(new Set(middleCandidates).size).toBe(middleCandidates.length);
    expect(middleEllipsisCandidates("claude-opus-4-5")).toEqual([]);
    expect(middleEllipsisCandidates("Ten stream")).toEqual([]);
  });

  it("keeps the trailing sidekick readable for two pairings that share a prefix", () => {
    const a = middleEllipsisCandidates(pairing);
    const b = middleEllipsisCandidates(otherPairing);
    expect(a.some((candidate) => candidate.includes("Haiku 5.5 Medium)"))).toBe(true);
    expect(b.some((candidate) => candidate.includes("Opus 5.5 Medium)"))).toBe(true);
    expect(a.filter((candidate) => candidate.includes("Opus"))).toEqual([]);
  });

  it("shows the longest middle truncation that fits and waits for every width", () => {
    const middleCandidates = middleEllipsisCandidates(pairing);
    const middleWidths = middleCandidates.map((candidate) => candidate.length * 7);
    const fullWidth = pairing.length * 7;
    expect(
      resolveTailEllipsis({
        candidates: middleCandidates,
        measurements: { boxWidth: 225, fullWidth, candidateWidths: middleWidths },
      }),
    ).toEqual({ kind: "truncated", text: "Fusion…Claude Haiku 5.5 Medium)" });
    expect(
      resolveTailEllipsis({
        candidates: middleCandidates,
        measurements: { boxWidth: 225, fullWidth, candidateWidths: middleWidths.slice(1) },
      }),
    ).toEqual({ kind: "measuring" });
  });
});
