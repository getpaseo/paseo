import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const CANONICAL_SVG = readFileSync(
  path.resolve(import.meta.dirname, "../../../../../assets/brand/marks/paseo-white.svg"),
  "utf8",
);
const CANONICAL_PATH = CANONICAL_SVG.match(/d="([^"]+)"/)?.[1] ?? "";
const CANONICAL_LOCKUP_SVG = readFileSync(
  path.resolve(import.meta.dirname, "../../../../../assets/brand/lockups/paseo-white.svg"),
  "utf8",
);
const CANONICAL_LOCKUP_PATHS = [...CANONICAL_LOCKUP_SVG.matchAll(/<path d="([^"]+)"/g)].map(
  (match) => match[1],
);
const CANONICAL_LOCKUP_MARK_PATH = CANONICAL_LOCKUP_PATHS[0] ?? "";
const CANONICAL_LOCKUP_WORDMARK_PATH = CANONICAL_LOCKUP_PATHS[1] ?? "";

async function renderWebProbe(contents: string) {
  const { outputFiles } = await build({
    stdin: {
      contents,
      resolveDir: path.resolve(import.meta.dirname, "../../.."),
      loader: "jsx",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    mainFields: ["browser", "module", "main"],
    conditions: ["browser"],
    resolveExtensions: [".web.tsx", ".web.ts", ".web.js", ".tsx", ".ts", ".js", ".json"],
    alias: { "react-native": "react-native-web", "@": path.resolve(import.meta.dirname, "../..") },
    jsx: "automatic",
    define: { __DEV__: "true", "process.env.NODE_ENV": '"development"' },
  });
  return spawnSync(process.execPath, ["-"], {
    input: outputFiles[0].text,
    encoding: "utf8",
  });
}

describe("PaseoLogo", () => {
  it("renders the canonical single-line stroked butterfly mark and tracks theme foreground color", async () => {
    const result = await renderWebProbe(`
      import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
      import { PaseoLogo } from "./src/components/icons/paseo-logo";

      StyleSheet.configure({
        themes: {
          light: { colors: { foreground: "#111111" } },
          dark: { colors: { foreground: "#eeeeee" } },
        },
        settings: { initialTheme: "light" },
      });

      const explicit = renderToStaticMarkup(<PaseoLogo size={24} color="#123456" />);
      const light = renderToStaticMarkup(<PaseoLogo size={32} />);
      const cropped = renderToStaticMarkup(<PaseoLogo size={72} cropped />);
      UnistylesRuntime.setTheme("dark");
      const dark = renderToStaticMarkup(<PaseoLogo size={32} />);
      console.log(JSON.stringify({ explicit, light, cropped, dark }));
    `);

    expect(result.status, result.stderr).toBe(0);
    const rendered = JSON.parse(result.stdout) as {
      explicit: string;
      light: string;
      cropped: string;
      dark: string;
    };

    expect(CANONICAL_PATH.length).toBeGreaterThan(0);
    expect(rendered.explicit).toContain('width="24"');
    expect(rendered.explicit).toContain('height="24"');
    expect(rendered.explicit).toContain('viewBox="0 0 700 700"');
    expect(rendered.explicit).toContain(`d="${CANONICAL_PATH}"`);
    expect(rendered.explicit).toContain('stroke="#123456"');
    expect(rendered.explicit).toContain('stroke-width="50"');
    expect(rendered.explicit).toContain('stroke-linecap="round"');
    expect(rendered.explicit).toContain('stroke-linejoin="round"');
    expect(rendered.explicit).toContain('fill="none"');

    expect(rendered.cropped).toContain('width="72"');
    expect(rendered.cropped).toContain('viewBox="86.4 86.4 527.4 527.4"');

    expect(rendered.light).toContain('width="32"');
    expect(rendered.light).toContain('stroke="#111111"');
    expect(rendered.dark).toContain('stroke="#eeeeee"');
  });

  it("renders the canonical Paseo lockup (mark + outlined wordmark) and tracks theme foreground color", async () => {
    const result = await renderWebProbe(`
      import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
      import { PaseoLockup } from "./src/components/icons/paseo-logo";

      StyleSheet.configure({
        themes: {
          light: { colors: { foreground: "#111111" } },
          dark: { colors: { foreground: "#eeeeee" } },
        },
        settings: { initialTheme: "light" },
      });

      const explicit = renderToStaticMarkup(<PaseoLockup height={22} color="#123456" />);
      const light = renderToStaticMarkup(<PaseoLockup height={22} />);
      UnistylesRuntime.setTheme("dark");
      const dark = renderToStaticMarkup(<PaseoLockup height={22} />);
      console.log(JSON.stringify({ explicit, light, dark }));
    `);

    expect(result.status, result.stderr).toBe(0);
    const rendered = JSON.parse(result.stdout) as {
      explicit: string;
      light: string;
      dark: string;
    };

    expect(CANONICAL_LOCKUP_MARK_PATH.length).toBeGreaterThan(0);
    expect(CANONICAL_LOCKUP_WORDMARK_PATH.length).toBeGreaterThan(0);
    expect(rendered.explicit).toContain('height="22"');
    expect(rendered.explicit).toContain('viewBox="0 0 580 144"');
    expect(rendered.explicit).toContain(`d="${CANONICAL_LOCKUP_MARK_PATH}"`);
    expect(rendered.explicit).toContain(`d="${CANONICAL_LOCKUP_WORDMARK_PATH}"`);
    expect(rendered.explicit).toContain('stroke="#123456"');
    expect(rendered.explicit).toContain('stroke-width="12.49"');
    expect(rendered.explicit).toContain('fill="#123456"');

    expect(rendered.light).toContain('stroke="#111111"');
    expect(rendered.light).toContain('fill="#111111"');
    expect(rendered.dark).toContain('stroke="#eeeeee"');
    expect(rendered.dark).toContain('fill="#eeeeee"');
  });
});
