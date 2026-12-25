import { describe, expect, it } from "vitest";
import {
  type MarkdownMatcherPattern,
  combineMarkdownPatterns,
  compileMarkdownMatcherPattern,
} from "./index";

function translate(pattern: RegExp): string {
  const result = compileMarkdownMatcherPattern(pattern);
  if (!result.ok) {
    throw new Error(`${pattern} was rejected: ${result.problem}`);
  }
  return result.pattern.source;
}

function compiled(pattern: RegExp): MarkdownMatcherPattern {
  const result = compileMarkdownMatcherPattern(pattern);
  if (!result.ok) {
    throw new Error(`${pattern} was rejected: ${result.problem}`);
  }
  return result.pattern;
}

function problemWith(pattern: RegExp): string | null {
  const result = compileMarkdownMatcherPattern(pattern);
  return result.ok ? null : result.problem;
}

/** A pattern the linter would have a plugin author rewrite, but JavaScript accepts. */
function written(source: string): RegExp {
  return new RegExp(source);
}

function canBuild(source: string): boolean {
  try {
    return written(source) instanceof RegExp;
  } catch {
    return false;
  }
}

function spans(pattern: RegExp, text: string): string[] {
  return [...text.matchAll(pattern)].map((match) => `${match.index}:${match[0]}`);
}

function originalSpans(pattern: RegExp, text: string): string[] {
  return spans(new RegExp(pattern.source, pattern.ignoreCase ? "gi" : "g"), text);
}

function translatedSpans(pattern: RegExp, text: string): string[] {
  return spans(new RegExp(translate(pattern), "g"), text);
}

/** Matches the pattern finds in `text` and then does not own. */
function disownedMatches(pattern: MarkdownMatcherPattern, text: string): string[] {
  const found = [...text.matchAll(new RegExp(pattern.source, "g"))].map((match) => match[0]);
  return found.filter((match) => !pattern.matchesText(match));
}

const REAL_WORLD_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/\b[A-Z]{2,5}-\d+\b/, "(?<![0-9A-Z_a-z])[A-Z]{2,5}-[0-9]+(?![0-9A-Z_a-z])"],
  [/\b[A-Z]+-\d+\b/, "(?<![0-9A-Z_a-z])[A-Z]+-[0-9]+(?![0-9A-Z_a-z])"],
  [/\beng-\d+\b/i, "(?<![0-9A-Z_a-z])[Ee][Nn][Gg]-[0-9]+(?![0-9A-Z_a-z])"],
  [/\b(?:ENG|OPS|SEC)-\d+\b/, "(?<![0-9A-Z_a-z])(?:ENG|OPS|SEC)-[0-9]+(?![0-9A-Z_a-z])"],
  [/\b(ENG|OPS)-(\d+)\b/, "(?<![0-9A-Z_a-z])(?:ENG|OPS)-(?:[0-9]+)(?![0-9A-Z_a-z])"],
  [/\b(?<team>[A-Z]+)-(?<id>\d+)\b/, "(?<![0-9A-Z_a-z])(?:[A-Z]+)-(?:[0-9]+)(?![0-9A-Z_a-z])"],
  [/#[0-9a-fA-F]{6}\b/, "#[0-9A-Fa-f]{6}(?![0-9A-Z_a-z])"],
  [/#(?:[0-9a-f]{3}){1,2}\b/i, "#(?:[0-9A-Fa-f]{3}){1,2}(?![0-9A-Z_a-z])"],
  [/#\d+\b/, "#[0-9]+(?![0-9A-Z_a-z])"],
  [/\B#\d+\b/, "(?<![0-9A-Z_a-z])#[0-9]+(?![0-9A-Z_a-z])"],
  [/(?<![\w./-])#\d+\b/, "(?<![\\x2d-9A-Z_a-z])#[0-9]+(?![0-9A-Z_a-z])"],
  [/@\w+/, "@[0-9A-Z_a-z]+"],
  [
    /\B@[a-z\d][a-z\d-]{0,38}(?![\w-])/i,
    "(?<![0-9A-Z_a-z])@[0-9A-Za-z][\\x2d0-9A-Za-z]{0,38}(?![\\x2d0-9A-Z_a-z])",
  ],
  [/\$[A-Z]{1,5}\b/, "\\x24[A-Z]{1,5}(?![0-9A-Z_a-z])"],
  [/\bCVE-\d{4}-\d{4,7}\b/, "(?<![0-9A-Z_a-z])CVE-[0-9]{4}-[0-9]{4,7}(?![0-9A-Z_a-z])"],
  [
    /\bGHSA(?:-[23456789cfghjmpqrvwx]{4}){3}\b/,
    "(?<![0-9A-Z_a-z])GHSA(?:-[2-9cf-hjmp-rv-x]{4}){3}(?![0-9A-Z_a-z])",
  ],
  [
    /\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\b/,
    "(?<![0-9A-Z_a-z])v?[0-9]+\\x2e[0-9]+\\x2e[0-9]+(?:-[\\x2e0-9A-Za-z]+)?(?:(?<=[0-9A-Z_a-z])(?![0-9A-Z_a-z])|(?<![0-9A-Z_a-z])(?=[0-9A-Z_a-z]))",
  ],
  [/\b[0-9a-f]{7,40}\b/, "(?<![0-9A-Z_a-z])[0-9a-f]{7,40}(?![0-9A-Z_a-z])"],
  [
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    "(?<![0-9A-Z_a-z])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Z_a-z])",
  ],
  [/\bINC-\d{3,8}\b/, "(?<![0-9A-Z_a-z])INC-[0-9]{3,8}(?![0-9A-Z_a-z])"],
  [
    /\b[A-Z][A-Z0-9]+-[A-Z0-9]{1,6}\b/,
    "(?<![0-9A-Z_a-z])[A-Z][0-9A-Z]+-[0-9A-Z]{1,6}(?![0-9A-Z_a-z])",
  ],
  [/\bPR #\d+/, "(?<![0-9A-Z_a-z])PR #[0-9]+"],
  [/\bRFC ?\d{3,5}\b/, "(?<![0-9A-Z_a-z])RFC ?[0-9]{3,5}(?![0-9A-Z_a-z])"],
  [
    /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\b/,
    "(?<![0-9A-Z_a-z])[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z(?![0-9A-Z_a-z])",
  ],
  [
    /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
    "(?<![0-9A-Z_a-z])[0-9]{1,3}(?:\\x2e[0-9]{1,3}){3}(?![0-9A-Z_a-z])",
  ],
  [
    /\bhttps?:\/\/sentry\.io\/issues\/\d+/,
    "(?<![0-9A-Z_a-z])https?:\\x2f\\x2fsentry\\x2eio\\x2fissues\\x2f[0-9]+",
  ],
  [
    /(?<![\w.-])[\w.-]+\/[\w.-]+#\d+/,
    "(?<![\\x2d\\x2e0-9A-Z_a-z])[\\x2d\\x2e0-9A-Z_a-z]+\\x2f[\\x2d\\x2e0-9A-Z_a-z]+#[0-9]+",
  ],
  [/\bTODO\(\w+\)/, "(?<![0-9A-Z_a-z])TODO\\x28[0-9A-Z_a-z]+\\x29"],
  [/:[a-z0-9_+-]{1,32}:/, ":[\\x2b\\x2d0-9_a-z]{1,32}:"],
  [/\bfoo|bar\b/, "(?<![0-9A-Z_a-z])foo|bar(?![0-9A-Z_a-z])"],
  [/caf\u00e9/, "café"],
  [/(?:😀|🎉)!/, "(?:😀|🎉)!"],
];

const REAL_WORLD_SOURCES = REAL_WORLD_PATTERNS.map(([pattern]) => pattern);

const SAMPLE_TEXT = [
  "Fix ENG-123, eng-7 and OPS-42; see SEC-9x and XENG-1 or ENG-1_2.",
  "Colors #ff00aa #FFF #abcdefg, issue #812, a#9, foo.#3, getpaseo/paseo#14829.",
  "Ping @alice, @bob-smith and mail@example.com about $AAPL, $toolong and $TSLA.",
  "CVE-2024-12345 GHSA-2c4f-g8h9-jmpq v1.2.3 2.0.0-rc.1 1.2.3.4 10.0.0.255",
  "9416e0ad94 1722d002da0f 550e8400-E29B-41d4-a716-446655440000 INC-20391",
  "PR #77 RFC 2119 RFC9110 2026-12-25T10:30:00Z https://sentry.io/issues/4821 TODO(mo) :tada: :+1:",
  "éENG-5 ENG-5é ٣ENG-6 ENG-٣ \u212aENG-7 foo bar food rebar café 😀! 🎉!",
].join("\n");

describe("compileMarkdownMatcherPattern", () => {
  describe("translation", () => {
    it.each(REAL_WORLD_PATTERNS)("translates %s", (pattern, expected) => {
      expect(translate(pattern)).toBe(expected);
    });

    it.each(REAL_WORLD_PATTERNS)("matches what %s matches in JavaScript", (pattern) => {
      expect(translatedSpans(pattern, SAMPLE_TEXT)).toEqual(originalSpans(pattern, SAMPLE_TEXT));
    });

    it("needs no flags: the i flag becomes both cases of each ASCII letter", () => {
      expect(translate(/\bEng-[a-f]+\b/gi)).toBe(
        "(?<![0-9A-Z_a-z])[Ee][Nn][Gg]-[A-Fa-f]+(?![0-9A-Z_a-z])",
      );
      // U+212A KELVIN SIGN and U+017F LONG S fold to k and s only with the u flag.
      expect(translatedSpans(/\bsk-\d\b/i, "SK-1 sk-2 \u212as-3 \u017fk-4 S\u212a-5")).toEqual([
        "0:SK-1",
        "5:sk-2",
      ]);
    });

    it("keeps \\d, \\w and \\b on ASCII next to letters and digits from other scripts", () => {
      expect(translate(/\d\w/)).toBe("[0-9][0-9A-Z_a-z]");
      // ICU and java.util.regex read é and ٣ as word characters and ٣ as a digit.
      expect(translatedSpans(/\bENG-\d+\b/, "éENG-1 ENG-2é ENG-٣ ENG-4٣")).toEqual([
        "1:ENG-1",
        "7:ENG-2",
        "20:ENG-4",
      ]);
    });

    it("writes \\b as one lookaround when the pattern fixes the character on the other side", () => {
      expect(translate(/\bab\b/)).toBe("(?<![0-9A-Z_a-z])ab(?![0-9A-Z_a-z])");
      expect(translate(/#\b\d/)).toBe("#(?=[0-9A-Z_a-z])[0-9]");
      expect(translate(/\d\b-/)).toBe("[0-9](?![0-9A-Z_a-z])-");
      expect(translate(/-\b\d/)).toBe("-(?=[0-9A-Z_a-z])[0-9]");
      expect(translate(/\B#\d\B/)).toBe("(?<![0-9A-Z_a-z])#[0-9](?=[0-9A-Z_a-z])");
      expect(translate(/a\B-\B/)).toBe("a(?=[0-9A-Z_a-z])-(?![0-9A-Z_a-z])");
    });

    it("writes \\b in full when either side can be a word character or not", () => {
      expect(translate(/#[a-z.]{2}\b/)).toBe(
        "#[\\x2ea-z]{2}(?:(?<=[0-9A-Z_a-z])(?![0-9A-Z_a-z])|(?<![0-9A-Z_a-z])(?=[0-9A-Z_a-z]))",
      );
      expect(translate(/#[a-z.]{2}\B/)).toBe(
        "#[\\x2ea-z]{2}(?:(?<=[0-9A-Z_a-z])(?=[0-9A-Z_a-z])|(?<![0-9A-Z_a-z])(?![0-9A-Z_a-z]))",
      );
      const texts = ["#ab #a.b #.a. #..", "#x.y..z", "#. #.a #b.", "#aé #.é #a. #a.é"];
      for (const text of texts) {
        expect(translatedSpans(/#[a-z.]{2}\b/, text)).toEqual(originalSpans(/#[a-z.]{2}\b/, text));
        expect(translatedSpans(/#[a-z.]{2}\B/, text)).toEqual(originalSpans(/#[a-z.]{2}\B/, text));
      }
    });

    it("reads \\b inside an optional or repeated group against the group's neighbors", () => {
      const patterns = [
        /x(?:\b-)?\d/,
        /(?:\b[a-z]-){2}\d/,
        /#(?:\b\d|\B-)\b/,
        /a(?:-\b)?(?:\bb)?\b/,
      ];
      const text = "x-1 x1 a-b-1 #1 #- a-b ab a- a-bc";
      for (const pattern of patterns) {
        expect(translatedSpans(pattern, text)).toEqual(originalSpans(pattern, text));
      }
    });

    it("writes every escape as the character it stands for", () => {
      expect(translate(written("\\x41\\u00e9\\t\\cI\\n\\r\\f\\v\\0"))).toBe(
        "Aé\\x09\\x09\\x0a\\x0d\\x0c\\x0b\\x00",
      );
      expect(translate(/\.\*\+\?\(\)\[\]\{\}\^\$\|\\\//)).toBe(
        "\\x2e\\x2a\\x2b\\x3f\\x28\\x29\\x5b\\x5d\\x7b\\x7d\\x5e\\x24\\x7c\\x5c\\x2f",
      );
      expect(translate(/[\b\-\]^.]x/)).toBe("[\\x08\\x2d\\x2e\\x5d\\x5e]x");
      expect(translate(/[a-c-]x/)).toBe("[\\x2da-c]x");
    });

    it("writes repeats in one form", () => {
      expect(translate(/#a{1}b{2,2}c{0,1}d{1,}e{0,}f{3,}g{2,5}/)).toBe("#ab{2}c?d+e*f{3,}g{2,5}");
    });

    it("treats capturing and named groups as plain groups, and drops one around the whole pattern", () => {
      expect(translate(/(\bENG-\d+|\bOPS-\d+)/)).toBe("(?<![0-9A-Z_a-z])(?:ENG-[0-9]+|OPS-[0-9]+)");
      expect(translate(/#(?<digits>\d\d)(x)?/)).toBe("#(?:[0-9][0-9])(?:x)?");
    });

    it("keeps the first lookbehind free of the characters the native wrapper trips on", () => {
      const sources = [
        translate(/(?<![+*{(?<!)])#\d+/),
        translate(/(?<=[)}+])\+\d{2}/),
        translate(/\b\w+\+\+/),
        ...REAL_WORLD_SOURCES.map(translate),
      ];
      for (const source of sources) {
        // The wrapper reads from the first "(?<=" or "(?<!" up to the first ")".
        const firstLookbehind = /\(\?<[=!](.*?)\)/.exec(source)?.[1] ?? "";
        expect(firstLookbehind).not.toMatch(/[*+{]/);
        expect(source).not.toMatch(/\(\?<[=!][^)]*$/);
      }
      expect(translate(/(?<![+*{(?<!)])#\d+/)).toBe(
        "(?<![\\x21\\x28-\\x2b\\x3c\\x3f\\x7b])#[0-9]+",
      );
    });

    it("matches the same text as the original on generated patterns", () => {
      const random = seededRandom(20261225);
      let compared = 0;
      for (let round = 0; round < 4000; round += 1) {
        const pattern = generatePattern(random);
        const result = compileMarkdownMatcherPattern(pattern);
        if (!result.ok) {
          continue;
        }
        compared += 1;
        const translated = new RegExp(result.pattern.source, "g");
        for (let sample = 0; sample < 12; sample += 1) {
          const text = generateText(random);
          expect({ pattern, text, spans: spans(translated, text) }).toEqual({
            pattern,
            text,
            spans: originalSpans(pattern, text),
          });
          const disowned = disownedMatches(result.pattern, text);
          expect({ pattern, text, disowned }).toEqual({ pattern, text, disowned: [] });
        }
      }
      expect(compared).toBeGreaterThan(1000);
    });
  });

  describe("syntax every engine reads the same way", () => {
    it.each([
      [/\bENG-\d+\b/m, 'remove the "m" flag: ^ and $ are not supported, so it has no effect'],
      [/\bENG-\d+\b/s, 'remove the "s" flag: "." is not supported, so it has no effect'],
      [
        /\bENG-\d+\b/u,
        'remove the "u" flag: \\d, \\w and \\b always match ASCII only, on every platform',
      ],
      [
        /\bENG-\d+\b/v,
        'remove the "v" flag: \\d, \\w and \\b always match ASCII only, on every platform',
      ],
      [/\bENG-\d+\b/y, 'remove the "y" flag: Paseo decides where matching starts'],
      [/\bENG-\d+\b/d, 'remove the "d" flag: only "i" and "g" are supported'],
      [
        /\bENG-.+\b/,
        '"." is not supported; list the characters it should match, such as [A-Za-z0-9]',
      ],
      [/\bENG\s\d+/, '"\\s" is not supported; write a space, or a class such as [ \\t]'],
      [/#\D+/, '"\\D" is not supported; list the characters to match, such as [A-Za-z]'],
      [/#\W+/, '"\\W" is not supported; list the characters to match, such as [-./]'],
      [/#\S+/, '"\\S" is not supported; list the characters to match, such as [A-Za-z0-9]'],
      [/#[\s]+/, '"\\s" is not supported; write a space, or a class such as [ \\t]'],
      [written("#[\\B]"), '"\\B" is not supported inside [...]'],
      [/#[^ ]+/, "negated classes such as [^a] are not supported; list the characters to match"],
      [
        /^#\d+/,
        '"^" is not supported; use \\b or a lookbehind such as (?<![A-Za-z0-9_]) to say what comes before a match',
      ],
      [
        /#\d+$/,
        '"$" is not supported; use \\b or a lookahead such as (?![A-Za-z0-9_]) to say what comes after a match',
      ],
      [/#\d+?x/, 'the lazy repeat "+?" is not supported; use "+"'],
      [/#\d{2,4}?x/, 'the lazy repeat "{2,4}?" is not supported; use "{2,4}"'],
      [/#(\d)\1/, 'the backreference or octal escape "\\1" is not supported'],
      [/#(?<n>\d)\k<n>/, 'the backreference "\\k" is not supported'],
      [
        written("#\\p{L}+"),
        '"\\p" is not supported; list the characters to match, such as [A-Za-z]',
      ],
      [
        written("#\\P{L}+"),
        '"\\P" is not supported; list the characters to match, such as [A-Za-z]',
      ],
      [written("#\\u{1F600}"), '"\\u" needs exactly 4 hex digits'],
      [written("#\\x4"), '"\\x" needs exactly 2 hex digits'],
      [written("#\\u12"), '"\\u" needs exactly 4 hex digits'],
      [/#\c1/, '"\\c" needs a letter, such as \\cI'],
      [written("#\\07"), 'the backreference or octal escape "\\0" is not supported'],
      [written("#\\q"), '"\\q" is not a supported escape; write "q"'],
      [/#a{2/, 'write "\\{" to match "{"'],
      [/#a}/, 'write "\\}" to match "}"'],
      [/#a]/, 'write "\\]" to match "]"'],
      [written("#[]x"), '"[]" matches nothing; list the characters to match'],
      [
        /#[\d-x]/,
        'a range inside [...] needs one character on each side, such as a-z; write "\\-" for a hyphen',
      ],
      [/#(?:a|)/, "the pattern has an empty alternative; write (?:...)? to make a part optional"],
      [/#a|/, "the pattern has an empty alternative; write (?:...)? to make a part optional"],
      [/#()/, "the pattern has an empty alternative; write (?:...)? to make a part optional"],
      [/#a{0}b/, '"{0}" repeats zero times; remove that part of the pattern'],
      [/#a{65}/, '"{65}" has a count above 64; the limit is 64'],
      [/#a{2,65}/, '"{2,65}" has a count above 64; the limit is 64'],
      [/#a{65,}/, '"{65,}" has a count above 64; the limit is 64'],
      [/#(?=a)?a/, '"(?=a)" cannot be repeated'],
      [
        /#(?:ab)+/,
        '"(?:ab)+" repeats a group without a limit, which is not supported; repeat one character or class, or give the group a limit such as {1,4}',
      ],
      [
        /#(?:ab)*/,
        '"(?:ab)*" repeats a group without a limit, which is not supported; repeat one character or class, or give the group a limit such as {1,4}',
      ],
      [
        /#(a+){2,}/,
        '"(a+){2,}" repeats a group without a limit, which is not supported; repeat one character or class, or give the group a limit such as {1,4}',
      ],
      [/#(?:ab){17}/, '"(?:ab){17}" repeats a group more than 16 times; the limit is 16'],
      [/#(?:ab){2,17}/, '"(?:ab){2,17}" repeats a group more than 16 times; the limit is 16'],
      [
        /#(?:a(?:bc){2})?(?:(?:x(?:yz){2})?!){3}/,
        '"(?:(?:x(?:yz){2})?!){3}" repeats a group that holds another repeated group, which is not supported; write the inner group out, or repeat one character or class',
      ],
      [
        /#(?=ab)a/,
        '"(?=ab)" is not supported; a lookahead or lookbehind takes one character or class, such as (?<![A-Za-z0-9_])',
      ],
      [
        /(?<!a|b)#\d/,
        '"(?<!a|b)" is not supported; a lookahead or lookbehind takes one character or class, such as (?<![A-Za-z0-9_])',
      ],
      [
        /(?<=a+)#\d/,
        '"(?<=a+)" is not supported; a lookahead or lookbehind takes one character or class, such as (?<![A-Za-z0-9_])',
      ],
      [
        written("#[😀🎉]"),
        '"[😀🎉]" holds a character outside the Basic Multilingual Plane, such as an emoji, which is not supported inside [...]; write it outside the class',
      ],
      [
        /#😀+/,
        "a character outside the Basic Multilingual Plane, such as an emoji, cannot take a repeat; write it once, or put it in a group that is optional or has a fixed count",
      ],
      [
        /#\ud83d/,
        "a character outside the Basic Multilingual Plane, such as an emoji, cannot take a repeat; write it once, or put it in a group that is optional or has a fixed count",
      ],
      [new RegExp("#\u2028"), "the line separators U+2028 and U+2029 are not supported"],
      [/#\u2029/, "the line separators U+2028 and U+2029 are not supported"],
      [
        /caf\u00e9/i,
        'the i flag covers ASCII letters only, and the pattern has "\\u00e9"; remove the flag and write both cases, such as [éÉ]',
      ],
    ])("rejects %s", (pattern, problem) => {
      expect(problemWith(pattern)).toBe(problem);
    });

    // Hermes and older V8 refuse this syntax themselves, before a pattern reaches Paseo.
    it.skipIf(!canBuild("#(?i:a)"))("rejects a group that changes flags", () => {
      expect(problemWith(new RegExp("#(?i:a)"))).toBe(
        '"(?i" groups are not supported; for case, set the i flag on the whole pattern',
      );
    });

    it("accepts an emoji as a whole character, optional or counted through a group", () => {
      expect(translate(/#😀(?:🎉)?(?:😀){2}/)).toBe("#😀(?:🎉)?(?:😀){2}");
    });

    it("gives the same answer however many times it is asked", () => {
      const pattern = /\b[A-Z]{2,5}-\d+\b/g;
      pattern.lastIndex = 7;
      expect(compileMarkdownMatcherPattern(pattern)).toEqual(
        compileMarkdownMatcherPattern(pattern),
      );
      expect(pattern.lastIndex).toBe(7);
    });
  });

  describe("speed on long text", () => {
    it.each([
      [/a*/, "the pattern can match empty text; make at least one character required"],
      [/#\d+|x?/, "the pattern can match empty text; make at least one character required"],
      [/\b(?=a)/, "the pattern can match empty text; make at least one character required"],
      [
        /\d+x/,
        '"\\d+" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with \\b or (?<!\\d), or with a character that "\\d+" cannot match',
      ],
      [
        /[A-Z]+-\d+/,
        '"[A-Z]+" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with \\b or (?<![A-Z]), or with a character that "[A-Z]+" cannot match',
      ],
      [
        /\b[\w.+-]+@[\w-]+\.[a-z]+/,
        '"[\\w.+-]+" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with (?<![\\w.+-]), or with a character that "[\\w.+-]+" cannot match',
      ],
      [
        /\B\w+!/,
        '"\\w+" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with \\b or (?<!\\w), or with a character that "\\w+" cannot match',
      ],
      [
        /a[a-z]*!/,
        '"[a-z]*" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with \\b or (?<![a-z]), or with a character that "[a-z]*" cannot match',
      ],
      // Both a repeat that restarts and one the rest overlaps: the guard is reported first.
      [
        /\b[a-z][a-z0-9-]*-\d+\b/,
        '"[a-z0-9-]*" can repeat across text where the pattern could start again, which is slow on long text; start the pattern with (?<![a-z0-9-]), or with a character that "[a-z0-9-]*" cannot match',
      ],
      [
        /\b\w+\d+x/,
        '"\\w+" can also match the text that follows it, and that text has no length limit, which is slow on long text; make the part after "\\w+" start with a character that "\\w+" cannot match',
      ],
      [
        /(?<![\w-])[\w-]+-\d+/,
        '"[\\w-]+" can also match the text that follows it, and that text has no length limit, which is slow on long text; make the part after "[\\w-]+" start with a character that "[\\w-]+" cannot match',
      ],
      [
        /\ba+a{9}/,
        "the pattern can read the same text in 10 ways, which is slow on long text; make each repeated or optional part unable to match the character that follows it",
      ],
      [
        /\b\d{1,3}\d{1,3}\d{1,3}x/,
        "the pattern can read the same text in 9 ways, which is slow on long text; make each repeated or optional part unable to match the character that follows it",
      ],
      [
        /\b(?:a{1,9}b|a{1,9}c|a{1,9}d)(?:x{1,9}y|x{1,9}z|x{1,9}!)/,
        "the pattern can read the same text in 9 ways, which is slow on long text; make each repeated or optional part unable to match the character that follows it",
      ],
      [
        /[a-z]{2,12}:/,
        "the pattern can start again in 11 places inside text it is already reading, which is slow on long text; start it with \\b or a lookbehind such as (?<![A-Za-z0-9_-]), or with a character that the rest cannot match",
      ],
      [
        /\b[\da-f]{4}(?::[\da-f]{4}){8}\b/,
        "the pattern can start again in 8 places inside text it is already reading, which is slow on long text; start it with \\b or a lookbehind such as (?<![A-Za-z0-9_-]), or with a character that the rest cannot match",
      ],
      // A \b whose direction depends on the text needs two lookbehinds at every character.
      [
        /\b[a-z.]{2}!/,
        '"\\b" at the start of the pattern must be followed by a character that is always a letter, digit or "_", or never one; use a lookbehind such as (?<![A-Za-z0-9_]) instead',
      ],
      [
        /\b-?\d{1,4}%/,
        '"\\b" at the start of the pattern must be followed by a character that is always a letter, digit or "_", or never one; use a lookbehind such as (?<![A-Za-z0-9_]) instead',
      ],
      [
        /x|\B[#a]!/,
        '"\\B" at the start of the pattern must be followed by a character that is always a letter, digit or "_", or never one; use a lookbehind such as (?<![A-Za-z0-9_]) instead',
      ],
    ])("rejects %s", (pattern, problem) => {
      expect(problemWith(pattern)).toBe(problem);
    });

    // Choices that consume nothing still multiply when something after them fails.
    it.each([
      `x${"(?:(?=a)|(?=[ab]))".repeat(16)}(?=b)`,
      "x(?:(?=a)|(?=[ab])){16}(?=b)",
      `${"(?:a?)?".repeat(17)}z`,
      `x${"(?:(?=a))?".repeat(17)}(?=b)`,
      `(?:ba{1,9}a|${"(?:a?)?".repeat(17)}z)y`,
    ])("counts the ways through parts that can consume nothing in %s", (source) => {
      expect(problemWith(written(source))).toMatch(/can read the same text in \d+ ways/);
    });

    it.each([
      // A repeat is safe behind \b when it holds only word characters.
      /\b\d+x/,
      /\b\w+!/,
      /\b[a-z]+_[a-z]+\b/,
      // A lookbehind over the repeat's own characters does the same for any class.
      /(?<![\w.+-])[\w.+-]+@[\w-]+\.[a-z]+/,
      /(?<![a-z])a[a-z]*!/,
      // A first character the repeat cannot match stops a second start inside it.
      /#\d+/,
      /@[a-z][\w-]*/,
      /\$\d+(?:\.\d\d)?/,
      /a-[a-z]+/,
      // Short bounded repeats may overlap what follows or be entered again.
      /(?<![\w-])[a-z][a-z0-9-]*[a-z0-9]\b/,
      /[A-Z]{2,5}-\d+/,
      /\b\d{1,3}\d{2}x/,
      /\b[\da-f]{4}(?::[\da-f]{4}){7}\b/,
      /(?<![\w.-])[\w.-]+\.(?:tsx?|md)\b/,
    ])("accepts %s", (pattern) => {
      expect(problemWith(pattern)).toBeNull();
    });

    it("limits how many alternatives one pattern has", () => {
      const words = [..."abcdefghijklmnopqrstuvwxyzABCDEFG"];
      expect(problemWith(new RegExp(`\\b(?:${words.slice(0, 32).join("|")})\\b`))).toBeNull();
      expect(problemWith(new RegExp(`\\b(?:${words.join("|")})\\b`))).toBe(
        'the pattern has 33 alternatives separated by "|"; the limit is 32',
      );
    });
  });
});

describe("matching a match on its own", () => {
  it.each([
    [/\bé\d+/, "^(?:é[0-9]+)$"],
    [/\b[A-Z]{2,5}-\d+\b/, "^(?:[A-Z]{2,5}-[0-9]+)$"],
    [/(?<=\w)#\d+/, "^(?:#[0-9]+)$"],
    [/404/, "^(?:404)$"],
    [/\bENG-\d+\b|(?<![\w.])#\d+(?!\w)/, "^(?:ENG-[0-9]+|#[0-9]+)$"],
  ])("drops what %s reads outside its match", (pattern, expected) => {
    expect(compiled(pattern).wholeTextSource).toBe(expected);
  });

  it.each([
    { pattern: /\bé\d+/, owns: ["é42"], rejects: ["xé42", "é42x", "é"] },
    {
      pattern: /\b[A-Z]{2,5}-\d+\b/,
      owns: ["ENG-412"],
      rejects: ["foo ENG-412", "ENG-412 bar", "ENG-412x", "ENG-", "eng-412"],
    },
    { pattern: /(?<=\w)#\d+/, owns: ["#12"], rejects: ["a#12", "#12a", "#"] },
    { pattern: /\beng-\d+\b/i, owns: ["eng-7", "Eng-7"], rejects: ["xeng-7", "eng-7x"] },
    { pattern: /(?<=\w)#\d+|\bINC-\d+\b/, owns: ["#1", "INC-2"], rejects: ["#1INC-2"] },
    // A lookbehind inside a group, or after an optional part, still reads outside some matches.
    { pattern: /(?:(?<=\w)#|!)\d+/, owns: ["#1", "!1"], rejects: ["a#1"] },
    { pattern: /x?(?<=\w)#\d+/, owns: ["#12", "x#12"], rejects: ["y#12"] },
    { pattern: /#\d+(?=\w)x?/, owns: ["#12", "#12x"], rejects: ["#12y"] },
    // \B after the last character asks for a letter that the match does not hold.
    { pattern: /@[a-z]+\B/, owns: ["@ab"], rejects: ["@ab1"] },
    // \b after a part that may or may not end in a letter.
    { pattern: /#[A-Z-]+\b/, owns: ["#AB", "#AB-"], rejects: ["#ab"] },
  ])("$pattern owns only what it can match", ({ pattern, owns, rejects }) => {
    const matcher = compiled(pattern);
    expect(owns.filter((text) => !matcher.matchesText(text))).toEqual([]);
    expect(rejects.filter((text) => matcher.matchesText(text))).toEqual([]);
  });

  it.each([
    { pattern: /#(?=[A-Z])\w+/, owns: "#Ab", rejects: "#ab" },
    { pattern: /#\w+(?<![0-9])/, owns: "#1a", rejects: "#a1" },
    { pattern: /@[a-z](?!x)[a-z]/, owns: "@ay", rejects: "@ax" },
    { pattern: /#[a-z-]\b[a-z-]/, owns: "#a-", rejects: "#ab" },
  ])("$pattern keeps the checks on its own characters", ({ pattern, owns, rejects }) => {
    const matcher = compiled(pattern);
    expect(matcher.matchesText(owns)).toBe(true);
    expect(matcher.matchesText(rejects)).toBe(false);
  });

  it.each(REAL_WORLD_PATTERNS)("owns everything %s finds", (pattern) => {
    expect(disownedMatches(compiled(pattern), SAMPLE_TEXT)).toEqual([]);
  });
});

describe("combineMarkdownPatterns", () => {
  function accepted(...patterns: RegExp[]): MarkdownMatcherPattern[] {
    return patterns.map((pattern) => {
      const result = compileMarkdownMatcherPattern(pattern);
      if (!result.ok) {
        throw new Error(`${pattern} was rejected: ${result.problem}`);
      }
      return result.pattern;
    });
  }

  function combinedSpans(own: string, patterns: RegExp[], text: string): string[] {
    return spans(new RegExp(combineMarkdownPatterns(own, accepted(...patterns)), "g"), text);
  }

  /** What trying each pattern in turn at every position finds, which is what "|" means. */
  function spansInOrder(patterns: RegExp[], text: string): string[] {
    const flat = accepted(...patterns)
      .map((pattern) => pattern.source)
      .join("|");
    return spans(new RegExp(flat, "g"), text);
  }

  it("returns Paseo's own pattern unchanged when no matcher adds one", () => {
    expect(combineMarkdownPatterns("(?<![a-z])own", [])).toBe("(?<![a-z])own");
  });

  it("cannot be handed a copy whose source disagrees with what it combines", () => {
    const [matcher] = accepted(/#\d/);
    // @ts-expect-error only compileMarkdownMatcherPattern makes a compiled pattern
    const copy: MarkdownMatcherPattern = { ...matcher, source: "@\\w" };
    expect(copy.source).not.toBe(matcher.source);
  });

  it("tries Paseo's own pattern first, then each matcher in order", () => {
    const own = String.raw`https?:\/\/[a-z.\/A-Z0-9#-]+`;
    const patterns = [/\b[A-Z]{2,5}-\d+\b/, /#[0-9a-f]{6}\b/i];
    expect(
      combinedSpans(own, patterns, "see https://x.io/ENG-1#aabbcc then ENG-2 and #AABBCC"),
    ).toEqual(["4:https://x.io/ENG-1#aabbcc", "35:ENG-2", "45:#AABBCC"]);
  });

  it("gives an earlier matcher the text two matchers both match", () => {
    expect(combinedSpans("own", [/\bENG-\d/, /\bENG-\d+/], "ENG-123")).toEqual(["0:ENG-1"]);
    expect(combinedSpans("own", [/\bENG-\d+/, /\bENG-\d/], "ENG-123")).toEqual(["0:ENG-123"]);
  });

  it("checks a lookbehind once for the matchers that start with the same one", () => {
    const matchers = accepted(
      /\bENG-\d+\b/,
      /#[0-9a-f]{6}\b/,
      /\bCVE-\d{4}-\d{4,7}\b/,
      /\B@[a-z]+/,
    );
    expect(combineMarkdownPatterns("own", matchers)).toBe(
      "own|(?<![0-9A-Z_a-z])(?:ENG-[0-9]+(?![0-9A-Z_a-z])|CVE-[0-9]{4}-[0-9]{4,7}(?![0-9A-Z_a-z])|@[a-z]+)|#[0-9a-f]{6}(?![0-9A-Z_a-z])",
    );
  });

  it("leaves a matcher after the ones it would otherwise overtake", () => {
    // "#1a" fits the second and the third pattern. Grouping the third with the first would put it
    // ahead of the second.
    const patterns = [/\bv\d+\b/, /#\d[a-z]/, /\B#\d+[a-z]?/];
    expect(combineMarkdownPatterns("own", accepted(...patterns))).toBe(
      "own|(?<![0-9A-Z_a-z])v[0-9]+(?![0-9A-Z_a-z])|#[0-9][a-z]|(?<![0-9A-Z_a-z])#[0-9]+[a-z]?",
    );
    expect(combinedSpans("own", patterns, "v2 #1a #22b")).toEqual(["0:v2", "3:#1a", "7:#22b"]);
  });

  it("finds what trying each matcher in turn finds", () => {
    const patterns = [
      /\b[A-Z]{2,5}-\d+\b/,
      /#(?:[0-9a-f]{3}){1,2}\b/i,
      /\beng-\d+\b/i,
      /\B@[a-z\d][a-z\d-]{0,38}(?![\w-])/i,
      /\bCVE-\d{4}-\d{4,7}\b/,
      /\b[0-9a-f]{7,40}\b/,
      /\B#\d+\b/,
      /:[a-z0-9_+-]{1,32}:/,
      /\bv?\d+\.\d+\.\d+\b/,
      /(?<![\w.-])[\w.-]+\/[\w.-]+#\d+/,
    ];
    const texts = [
      "ENG-1 eng-2 #fff #123 #12 @me-you CVE-2024-12345 9416e0a :tada: v1.2.3 a/b#4",
      "#abc#123 @a@b ENG-12-3 deadbeef-1 1.2.3.4 :a:b: x/y#1#2 #1234567",
      "éENG-1 ENG-1é #fffé @é :é: 1.2.3é CVE-2024-1234é",
    ];
    for (const text of texts) {
      expect(combinedSpans("own", patterns, text)).toEqual(spansInOrder(patterns, text));
    }
  });
});

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, choices: readonly T[]): T {
  return choices[Math.floor(random() * choices.length)];
}

const ATOMS = [
  ..."aBc1_-#@ ék s",
  "\\.",
  "[a-c]",
  "[A-Z]",
  "[\\w-]",
  "[0-9a-f]",
  "\\d",
  "\\w",
  "[.#-]",
  "[k-s]",
  "\\x41",
  "\\/",
];
const REPEATS = ["", "", "", "?", "*", "+", "{2}", "{1,3}", "{2,}"];
const ASSERTIONS = [
  "\\b",
  "\\B",
  "(?<![\\w.])",
  "(?=[a-z])",
  "(?!\\d)",
  "(?<=#)",
  "(?<!a)",
  "(?!-)",
];
const GROUP_OPENINGS = ["(?:", "("];
const GROUP_REPEATS = ["", "", "?", "{2}", "{3}", "{1,2}", "{0,3}"];
const TEXT_CHARS = [..."aAbBcCkKsS019_-#@. /éÉxfFZ", "\u212a", "\u017f", "\u0661", "😀"];

function generatePattern(random: () => number): RegExp {
  const source = generateAlternatives(random, 0);
  return new RegExp(source, random() < 0.3 ? "i" : "");
}

function generateAlternatives(random: () => number, depth: number): string {
  const count = random() < 0.7 ? 1 : 2 + Math.floor(random() * 2);
  return Array.from({ length: count }, () => generateSequence(random, depth)).join("|");
}

function generateSequence(random: () => number, depth: number): string {
  const length = 1 + Math.floor(random() * 4);
  let source = "";
  for (let index = 0; index < length; index += 1) {
    const kind = random();
    if (kind < 0.2) {
      source += pick(random, ASSERTIONS);
    } else if (kind < 0.32 && depth === 0) {
      const body = generateAlternatives(random, depth + 1);
      source += `${pick(random, GROUP_OPENINGS)}${body})${pick(random, GROUP_REPEATS)}`;
    } else {
      source += pick(random, ATOMS) + pick(random, REPEATS);
    }
  }
  return source;
}

function generateText(random: () => number): string {
  const length = Math.floor(random() * 30);
  return Array.from({ length }, () => pick(random, TEXT_CHARS)).join("");
}
