import { RenderProfile } from "@/utils/render-profiler";
import { useCallback, useState, type ComponentProps } from "react";
import { ExpoRoot } from "expo-router";
import Head from "expo-router/head";
import { QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { queryClient } from "@/data/query-client";
import { I18nProvider } from "@/i18n/provider";
import { getInitialSafeAreaMetrics } from "@/navigation/initial-safe-area-metrics";
import { installRouteLeavePopStateGuard } from "@/navigation/route-leave-guard";
import { RootErrorBoundary } from "@/components/root-error-boundary";
import { KeyboardRoot } from "@/keyboard";

let cachedContext: ComponentProps<typeof ExpoRoot>["context"] | null = null;

function getRootRouteContext(): ComponentProps<typeof ExpoRoot>["context"] {
  if (!cachedContext) {
    // Keep Expo's platform filtering, route root, and lazy import configuration.
    cachedContext = (
      require("expo-router/_ctx") as {
        ctx: ComponentProps<typeof ExpoRoot>["context"];
      }
    ).ctx;
  }
  return cachedContext;
}

export function RootApp() {
  return (
    <RenderProfile id="App">
      <KeyboardRoot>
        <RootRouter context={getRootRouteContext()} />
      </KeyboardRoot>
    </RenderProfile>
  );
}

export function RootRouter({ context: routes }: Pick<ComponentProps<typeof ExpoRoot>, "context">) {
  // Attach the web popstate guard before ExpoRoot's effect registers its history listener.
  useState(() => {
    installRouteLeavePopStateGuard();
    return true;
  });
  const [initialMetrics] = useState(getInitialSafeAreaMetrics);
  const [generation, setGeneration] = useState(0);
  const reload = useCallback(() => setGeneration((value) => value + 1), []);

  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootErrorBoundary key={generation} onReload={reload}>
            <Head.Provider>
              {/* Recreate the router at a safe destination before a failed route can mount. */}
              <ExpoRoot context={routes} location={generation === 0 ? undefined : "/new"} />
            </Head.Provider>
          </RootErrorBoundary>
        </SafeAreaProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}
