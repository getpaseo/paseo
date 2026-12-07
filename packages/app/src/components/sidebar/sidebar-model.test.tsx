/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { SidebarModelProvider, useSidebarModel } from "./sidebar-model";

function Provider({ children }: { children: ReactNode }) {
  return <SidebarModelProvider active>{children}</SidebarModelProvider>;
}

describe("sidebar model", () => {
  // Every sidebar surface reads this model, so a new value re-renders the whole sidebar.
  it("keeps the model while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), { wrapper: Provider });
    const previous = result.current;

    rerender();

    expect(result.current).toBe(previous);
  });
});
