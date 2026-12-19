import { describe, expect, it } from "vitest";
import {
  composerToolbarGeometry,
  resolveComposerControlDensity,
  resolveComposerControlPresentation,
  resolveModelTriggerLabels,
} from "./layout";

const POINTER = composerToolbarGeometry("pointer");
const TOUCH = composerToolbarGeometry("touch");

describe("composer control layout", () => {
  it("removes labels, then folds controls, then drops the model label as the toolbar narrows", () => {
    expect(resolveComposerControlPresentation("full")).toEqual({
      showCarets: true,
      showProfileLabel: true,
      showThinkingLabel: true,
      showModeLabel: true,
      aggregateFeatures: false,
      foldControls: false,
      showModelLabel: true,
    });
    expect(resolveComposerControlPresentation("condensed")).toMatchObject({
      showCarets: false,
      showProfileLabel: true,
      showThinkingLabel: false,
      showModeLabel: true,
      aggregateFeatures: true,
      foldControls: false,
    });
    expect(resolveComposerControlPresentation("tight")).toMatchObject({
      showProfileLabel: false,
      showModeLabel: false,
      foldControls: false,
      showModelLabel: true,
    });
    expect(resolveComposerControlPresentation("compact")).toMatchObject({
      showProfileLabel: true,
      foldControls: true,
      showModelLabel: true,
    });
    expect(resolveComposerControlPresentation("compactTight")).toMatchObject({
      showProfileLabel: false,
      foldControls: true,
      showModelLabel: true,
    });
    expect(resolveComposerControlPresentation("iconOnly")).toMatchObject({
      showProfileLabel: false,
      foldControls: true,
      showModelLabel: false,
    });
  });

  it("uses local available width and hysteresis to avoid density churn", () => {
    const controls = {
      hasModel: true,
      hasThinking: true,
      hasMode: true,
      features: [{ type: "toggle" as const }],
      pluginItemsWidth: 0,
      fontScale: 1,
    };

    expect(
      resolveComposerControlDensity({
        availableWidth: 420,
        currentDensity: "full",
        geometry: POINTER,
        controls,
      }),
    ).toBe("full");
    expect(
      resolveComposerControlDensity({
        availableWidth: 380,
        currentDensity: "full",
        geometry: POINTER,
        controls,
      }),
    ).toBe("condensed");

    // An active profile pill reserves its own control width in full/condensed floors (label capped
    // at 120px) and collapses to an icon-only slot in tight/compactTight floors.
    expect(
      resolveComposerControlDensity({
        availableWidth: 420,
        currentDensity: "full",
        geometry: POINTER,
        controls: { ...controls, profileLabel: "Team Lead" },
      }),
    ).toBe("condensed");
    expect(
      resolveComposerControlDensity({
        availableWidth: 600,
        currentDensity: "full",
        geometry: POINTER,
        controls: { ...controls, profileLabel: "Very Long Agent Profile Name That Caps At 120px" },
      }),
    ).toBe("full");
    expect(
      resolveComposerControlDensity({
        availableWidth: 360,
        currentDensity: "condensed",
        geometry: POINTER,
        controls: { ...controls, profileLabel: "Team Lead" },
      }),
    ).toBe("tight");
    expect(
      resolveComposerControlDensity({
        availableWidth: 290,
        currentDensity: "condensed",
        geometry: POINTER,
        controls,
      }),
    ).toBe("condensed");
    expect(
      resolveComposerControlDensity({
        availableWidth: 280,
        currentDensity: "condensed",
        geometry: POINTER,
        controls,
      }),
    ).toBe("tight");
    expect(
      resolveComposerControlDensity({
        availableWidth: 300,
        currentDensity: "tight",
        geometry: POINTER,
        controls,
      }),
    ).toBe("tight");
    expect(
      resolveComposerControlDensity({
        availableWidth: 312,
        currentDensity: "tight",
        geometry: POINTER,
        controls,
      }),
    ).toBe("condensed");
  });

  it("budgets extra features and larger text before restoring full labels", () => {
    const base = {
      availableWidth: 430,
      currentDensity: "condensed" as const,
      geometry: POINTER,
    };

    expect(
      resolveComposerControlDensity({
        ...base,
        controls: {
          hasModel: true,
          hasThinking: true,
          hasMode: true,
          features: [{ type: "toggle" }],
          pluginItemsWidth: 0,
          fontScale: 1,
        },
      }),
    ).toBe("full");
    expect(
      resolveComposerControlDensity({
        ...base,
        controls: {
          hasModel: true,
          hasThinking: true,
          hasMode: true,
          features: [{ type: "toggle" }, { type: "select", label: "Tools" }],
          pluginItemsWidth: 0,
          fontScale: 1,
        },
      }),
    ).toBe("condensed");
    expect(
      resolveComposerControlDensity({
        ...base,
        controls: {
          hasModel: true,
          hasThinking: true,
          hasMode: true,
          features: [{ type: "toggle" }],
          pluginItemsWidth: 0,
          fontScale: 1.25,
        },
      }),
    ).toBe("condensed");
  });

  it("condenses before a labeled feature would overflow", () => {
    const base = {
      availableWidth: 430,
      currentDensity: "full" as const,
      geometry: POINTER,
      controls: {
        hasModel: true,
        hasThinking: true,
        hasMode: true,
        pluginItemsWidth: 0,
        fontScale: 1,
      },
    };

    expect(
      resolveComposerControlDensity({
        ...base,
        controls: { ...base.controls, features: [{ type: "toggle" }] },
      }),
    ).toBe("full");
    expect(
      resolveComposerControlDensity({
        ...base,
        controls: {
          ...base.controls,
          features: [{ type: "select", label: "A much longer localized feature label" }],
        },
      }),
    ).toBe("condensed");
  });

  describe("plugin items", () => {
    const base = {
      availableWidth: 430,
      currentDensity: "full" as const,
      geometry: POINTER,
    };
    const controls = {
      hasModel: true,
      hasThinking: true,
      hasMode: true,
      features: [],
      fontScale: 1,
      pluginItemsWidth: 0,
    };

    it("budgets the width the items measured, so an icon toggle fits where a label would not", () => {
      expect(
        resolveComposerControlDensity({
          ...base,
          controls: { ...controls, pluginItemsWidth: 28 },
        }),
      ).toBe("full");
      expect(
        resolveComposerControlDensity({
          ...base,
          controls: { ...controls, pluginItemsWidth: 125 },
        }),
      ).toBe("condensed");
    });

    it("reserves no overflow button for items that render nothing", () => {
      // 264 for the condensed row; an overflow button would take it to 296.
      const tight = { ...base, availableWidth: 290, currentDensity: "tight" as const };
      expect(resolveComposerControlDensity({ ...tight, controls })).toBe("condensed");
      expect(
        resolveComposerControlDensity({
          ...tight,
          controls: { ...controls, pluginItemsWidth: 28 },
        }),
      ).toBe("tight");
    });

    it("holds either density at the full floor while the items' width stays the same", () => {
      // 412 is the full floor with a 28-wide item, and 12 the hysteresis.
      const atFloor = { ...base, availableWidth: 412 - 12 };
      const withItem = { ...controls, pluginItemsWidth: 28 };
      expect(resolveComposerControlDensity({ ...atFloor, controls: withItem })).toBe("full");
      expect(
        resolveComposerControlDensity({
          ...atFloor,
          currentDensity: "condensed",
          controls: withItem,
        }),
      ).toBe("condensed");
    });
  });

  it("gives every toolbar control one shell and one glyph per role and control sizing", () => {
    const pointerGlyph = { size: 16, strokeWidth: 1.5, tone: "muted" };
    expect(POINTER).toEqual({
      controlSize: 28,
      glyphs: { icon: pointerGlyph, label: pointerGlyph },
      controlGap: 4,
      iconLabelGap: 4,
      labelPadding: 8,
      caretSize: 14,
    });
    expect(TOUCH).toMatchObject({
      controlSize: 36,
      glyphs: {
        icon: { size: 20, strokeWidth: 1.75, tone: "foreground" },
        label: { size: 20, strokeWidth: 1.75, tone: "muted" },
      },
      controlGap: 0,
      labelPadding: 8,
    });
  });

  it("budgets an icon-only select as the icon it draws", () => {
    // Codex's service tier: a select whose toolbar trigger is an icon. 476 with its icon, 543 with
    // the label "Priority", against a 502-wide toolbar.
    const controls = {
      hasModel: true,
      hasThinking: true,
      hasMode: true,
      features: [{ type: "select" as const, label: null }, { type: "toggle" as const }],
      fontScale: 1,
      pluginItemsWidth: 28,
    };

    expect(
      resolveComposerControlDensity({
        availableWidth: 502,
        currentDensity: "condensed",
        geometry: POINTER,
        controls,
      }),
    ).toBe("full");
  });

  it("budgets touch-sized controls, so a touch toolbar condenses at a width a pointer one fits", () => {
    const input = {
      availableWidth: 400,
      currentDensity: "full" as const,
      controls: {
        hasModel: true,
        hasThinking: true,
        hasMode: true,
        features: [{ type: "toggle" as const }],
        fontScale: 1,
        pluginItemsWidth: 0,
      },
    };

    expect(resolveComposerControlDensity({ ...input, geometry: POINTER })).toBe("full");
    expect(resolveComposerControlDensity({ ...input, geometry: TOUCH })).toBe("condensed");
  });

  describe("touch toolbar on an iPad in portrait, sidebar docked", () => {
    // Codex: model, thinking, mode and two toggle features. Touch controls lay out at their
    // 36pt highlight with no gap, so icon-only thinking, mode and features need 108.
    const controls = {
      hasModel: true,
      hasThinking: true,
      hasMode: true,
      features: [{ type: "toggle" as const }, { type: "toggle" as const }],
      fontScale: 1,
      pluginItemsWidth: 0,
    };

    it("keeps the model family label with icon-only controls on an empty draft", () => {
      expect(
        resolveComposerControlDensity({
          availableWidth: 280,
          currentDensity: "full",
          geometry: TOUCH,
          controls,
        }),
      ).toBe("tight");
    });

    it("keeps the icon-only controls once an attachment brings in send", () => {
      expect(
        resolveComposerControlDensity({
          availableWidth: 240,
          currentDensity: "tight",
          geometry: TOUCH,
          controls,
        }),
      ).toBe("tight");
    });

    it("folds thinking, mode and features into the model control below their width", () => {
      expect(
        resolveComposerControlDensity({
          availableWidth: 180,
          currentDensity: "tight",
          geometry: TOUCH,
          controls,
        }),
      ).toBe("compact");
    });

    it("drops the model label only after the controls are folded", () => {
      expect(
        resolveComposerControlDensity({
          availableWidth: 64,
          currentDensity: "compact",
          geometry: TOUCH,
          controls,
        }),
      ).toBe("iconOnly");
    });
  });

  it("starts a compact composer at the folded toolbar however wide it is", () => {
    const input = {
      currentDensity: "compact" as const,
      geometry: TOUCH,
      minimumDensity: "compact" as const,
      controls: {
        hasModel: true,
        hasThinking: true,
        hasMode: true,
        features: [],
        fontScale: 1,
        pluginItemsWidth: 0,
      },
    };

    expect(resolveComposerControlDensity({ ...input, availableWidth: 600 })).toBe("compact");
    // The thinking label is not budgeted: it gives way before the model family label does.
    expect(resolveComposerControlDensity({ ...input, availableWidth: 96 })).toBe("compact");
    expect(resolveComposerControlDensity({ ...input, availableWidth: 64 })).toBe("iconOnly");
  });

  it("collapses a compact composer's profile label to its icon before squeezing the model label", () => {
    const pickPresentation = (availableWidth: number, profileLabel: string) =>
      resolveComposerControlPresentation(
        resolveComposerControlDensity({
          availableWidth,
          currentDensity: "compact",
          geometry: TOUCH,
          minimumDensity: "compact",
          controls: {
            hasModel: true,
            hasThinking: true,
            hasMode: true,
            features: [],
            profileLabel,
            fontScale: 1,
            pluginItemsWidth: 0,
          },
        }),
      );

    // Wide folded toolbar (~480px+): both profile and model labels fit.
    expect(pickPresentation(289, "Team Lead")).toMatchObject({
      foldControls: true,
      showProfileLabel: true,
      showModelLabel: true,
    });

    // Portrait phone (~390px -> 199px toolbar, ~360px -> 169px toolbar): profile drops to its
    // icon while the model keeps its label.
    for (const profileLabel of ["Team Lead", "Senior Frontend Reviewer"]) {
      expect(pickPresentation(199, profileLabel)).toMatchObject({
        foldControls: true,
        showProfileLabel: false,
        showModelLabel: true,
      });
      expect(pickPresentation(169, profileLabel)).toMatchObject({
        foldControls: true,
        showProfileLabel: false,
        showModelLabel: true,
      });
    }

    // Narrowest phone (~320px -> 129px toolbar): both drop to icons so neither clips offscreen.
    expect(pickPresentation(120, "Senior Frontend Reviewer")).toMatchObject({
      foldControls: true,
      showProfileLabel: false,
      showModelLabel: false,
    });
  });
});

describe("folded model control labels", () => {
  it("shows the thinking label while the model label fits beside it in full", () => {
    expect(
      resolveModelTriggerLabels({
        hasThinking: true,
        measurements: { availableWidth: 191, fullWidth: 190 },
      }),
    ).toBe("modelAndThinking");
  });

  it("hides the thinking label when rounded widths tie", () => {
    // On the web, 203.14 of labels and a 203 frame both report 203.
    expect(
      resolveModelTriggerLabels({
        hasThinking: true,
        measurements: { availableWidth: 203, fullWidth: 203 },
      }),
    ).toBe("model");
  });

  it("hides the thinking label before the model label would truncate", () => {
    expect(
      resolveModelTriggerLabels({
        hasThinking: true,
        measurements: { availableWidth: 189.5, fullWidth: 190 },
      }),
    ).toBe("model");
    expect(
      resolveModelTriggerLabels({
        hasThinking: true,
        measurements: { availableWidth: 90, fullWidth: 190 },
      }),
    ).toBe("model");
  });

  it("decides nothing until both widths are measured", () => {
    expect(resolveModelTriggerLabels({ hasThinking: true, measurements: {} })).toBe("measuring");
    expect(
      resolveModelTriggerLabels({ hasThinking: true, measurements: { availableWidth: 300 } }),
    ).toBe("measuring");
    expect(resolveModelTriggerLabels({ hasThinking: true, measurements: { fullWidth: 120 } })).toBe(
      "measuring",
    );
  });

  it("needs no measurement without a thinking label", () => {
    expect(resolveModelTriggerLabels({ hasThinking: false, measurements: {} })).toBe("model");
  });
});
