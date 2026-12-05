import type { Page } from "@playwright/test";

const EVALUATED_MODULES_KEY = "__paseoEvaluatedModules";

/**
 * Records every Metro module the page evaluates, in order. Metro's runtime assigns its module
 * definer to `globalThis.__d` before the bundle calls `__d(factory, id, deps, path)`; trapping that
 * assignment wraps each factory so it logs the module path (dev bundles pass it as the 4th argument)
 * when the module first evaluates. Install before navigating; each new document records afresh.
 */
export async function recordModuleEvaluation(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    type Factory = (...args: unknown[]) => unknown;
    type Define = (factory: Factory, id: unknown, ...rest: unknown[]) => unknown;
    const evaluated: string[] = [];
    let define: Define | undefined;
    const recordingDefine: Define = (factory, id, ...rest) => {
      const modulePath = typeof rest[1] === "string" ? rest[1] : String(id);
      return define?.(
        function (this: unknown, ...args: unknown[]) {
          evaluated.push(modulePath);
          return factory.apply(this, args);
        },
        id,
        ...rest,
      );
    };
    Object.defineProperty(globalThis, key, { value: evaluated });
    Object.defineProperty(globalThis, "__d", {
      configurable: true,
      get: () => (define ? recordingDefine : undefined),
      set: (next: Define) => {
        define = next;
      },
    });
  }, EVALUATED_MODULES_KEY);
}

export async function readEvaluatedModules(page: Page): Promise<string[]> {
  return page.evaluate((key) => {
    const evaluated = (globalThis as unknown as Record<string, string[] | undefined>)[key];
    if (!evaluated) {
      throw new Error("Module evaluation was not recorded. Call recordModuleEvaluation first.");
    }
    return evaluated.slice();
  }, EVALUATED_MODULES_KEY);
}
