import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// R8 renames every class that no keep rule names. The Markdown engine builds some views by
// string (`Class.forName`), so a keep rule that names the wrong package lets R8 rename the class
// in the release APK, the lookup fails, and the engine silently falls back to an empty view.

const androidDir = path.resolve(__dirname, "../react-native-enriched-markdown/android");

function kotlinFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return kotlinFiles(full);
    return entry.name.endsWith(".kt") ? [full] : [];
  });
}

const consumerRules = readFileSync(path.join(androidDir, "consumer-rules.pro"), "utf8");
const keptClasses = [...consumerRules.matchAll(/^-keep\s+class\s+([\w.$*]+)/gm)].map((m) => m[1]);

const mainSources = kotlinFiles(path.join(androidDir, "src/main"));
const reflectedClasses = mainSources.flatMap((file) =>
  [...readFileSync(file, "utf8").matchAll(/Class\.forName\("([\w.]+)"\)/g)].map((m) => m[1]),
);

function isKept(className: string): boolean {
  return keptClasses.some((rule) =>
    rule.endsWith(".**") ? className.startsWith(rule.slice(0, -2)) : rule === className,
  );
}

describe("react-native-enriched-markdown consumer-rules.pro", () => {
  it("keeps every class the engine loads by name", () => {
    expect(reflectedClasses.length).toBeGreaterThan(0);
    expect(reflectedClasses.filter((className) => !isKept(className))).toEqual([]);
  });
});
