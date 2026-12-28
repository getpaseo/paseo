package com.horcrux.svg;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.content.ComponentCallbacks2;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.util.DisplayMetrics;
import android.view.View;
import com.facebook.react.bridge.BridgeReactContext;
import com.facebook.react.bridge.DynamicFromObject;
import com.facebook.react.bridge.JavaOnlyArray;
import com.facebook.react.bridge.JavaOnlyMap;
import com.facebook.react.uimanager.DisplayMetricsHolder;
import com.facebook.react.uimanager.events.EventDispatcher;
import com.facebook.react.uimanager.events.EventDispatcherProvider;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(manifest = Config.NONE, sdk = {34})
public class SvgBitmapCacheTest {
  private Application app;
  private DrawingContext reactContext;
  private SvgBitmapCache cache;

  private interface SvgFactory {
    SvgView create();
  }

  private static final class DrawingContext extends BridgeReactContext
      implements EventDispatcherProvider {
    DrawingContext(Context context) {
      super(context);
    }

    @Override
    public EventDispatcher getEventDispatcher() {
      return null;
    }
  }

  @Before
  public void setUp() {
    app = RuntimeEnvironment.getApplication();
    setDensity(2.0f);
    reactContext = new DrawingContext(app);
    cache = new SvgBitmapCache(512 * 1024, 64, 128, 64 * 1024, 4 * 1024);
  }

  @After
  public void tearDown() {
    cache.clear();
    SvgBitmapCache.getShared().clear();
    setDensity(1.0f);
  }

  private void setDensity(float density) {
    DisplayMetrics metrics = new DisplayMetrics();
    metrics.density = density;
    metrics.scaledDensity = density;
    metrics.densityDpi = Math.round(density * 160f);
    metrics.widthPixels = 1080;
    metrics.heightPixels = 2400;
    DisplayMetricsHolder.setWindowDisplayMetrics(metrics);
    DisplayMetricsHolder.setScreenDisplayMetrics(metrics);
  }

  private SvgView createIcon(String pathD, int strokeColor) {
    SvgView svg = new SvgView(reactContext);
    svg.setBitmapCacheForTesting(cache);
    svg.setMinX(0f);
    svg.setMinY(0f);
    svg.setVbWidth(24f);
    svg.setVbHeight(24f);
    svg.setAlign("xMidYMid");
    svg.setMeetOrSlice(0);

    PathView path = new PathView(reactContext);
    path.setD(pathD);
    path.setStroke(JavaOnlyMap.of("type", 0, "payload", strokeColor));
    path.setStrokeWidth(new DynamicFromObject(2.0));
    path.setStrokeLinecap(1);
    path.setStrokeLinejoin(1);
    svg.addView(path);
    return svg;
  }

  private SvgView createSizedIcon(String pathD, int strokeColor, int width, int height) {
    SvgView svg = createIcon(pathD, strokeColor);
    layoutView(svg, width, height);
    return svg;
  }

  private static void layoutView(SvgView svg, int width, int height) {
    svg.measure(
        View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
        View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
    svg.layout(0, 0, width, height);
  }

  private Bitmap drawSvg(SvgView svg, int width, int height) {
    layoutView(svg, width, height);
    Bitmap target = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
    svg.draw(new Canvas(target));
    return target;
  }

  /**
   * Asserts that a variant stays cacheable (two identical instances share one cached bitmap) while
   * remaining distinct from {@code baseBitmap}.
   */
  private void assertDistinctAndCached(
      String label, Bitmap baseBitmap, int width, int height, SvgFactory factory) {
    SvgView first = factory.create();
    SvgView peer = factory.create();
    Bitmap out1 = drawSvg(first, width, height);
    Bitmap out2 = drawSvg(peer, width, height);
    try {
      Bitmap variantBitmap = first.getCurrentBitmap();
      assertNotNull(label + ": variant must render", variantBitmap);
      assertNotSame(label + ": variant must miss base bitmap", baseBitmap, variantBitmap);
      assertSame(
          label + ": identical variant peer must share cached bitmap",
          variantBitmap,
          peer.getCurrentBitmap());
    } finally {
      out1.recycle();
      out2.recycle();
    }
  }

  @Test
  public void identicalIconsShareSingleBitmapAndSurvivePeerDetach() {
    SvgView first = createIcon("M4 12 L20 12", Color.WHITE);
    SvgView second = createIcon("M4 12 L20 12", Color.WHITE);

    Bitmap out1 = drawSvg(first, 48, 48);
    Bitmap out2 = drawSvg(second, 48, 48);
    try {
      Bitmap shared = first.getCurrentBitmap();
      assertNotNull(shared);
      assertSame("identical SVGs must share one cached Bitmap", shared, second.getCurrentBitmap());
      assertEquals(1, cache.size());

      // Detaching or invalidating one view must never recycle the shared bitmap.
      first.onDetachedFromWindow();
      assertFalse("shared bitmap must not be recycled on detach", shared.isRecycled());

      // Second view continues drawing cleanly after the first detached.
      Bitmap out3 = drawSvg(second, 48, 48);
      try {
        assertSame(shared, second.getCurrentBitmap());
      } finally {
        out3.recycle();
      }
    } finally {
      out1.recycle();
      out2.recycle();
    }
  }

  @Test
  public void deferredPathParseStillResolvesOnDirectGetPath() {
    PathView path = new PathView(reactContext);
    path.setD("M0 0 L10 10");
    assertFalse("direct getPath must parse deferred path data", path.getPath(null, null).isEmpty());
  }

  @Test
  public void missesOnVisualParameterChangesWhileRemainingCacheable() {
    SvgView base = createIcon("M4 12 L20 12", Color.RED);
    Bitmap baseOut = drawSvg(base, 48, 48);
    Bitmap baseBitmap = base.getCurrentBitmap();
    assertNotNull(baseBitmap);

    try {
      assertDistinctAndCached(
          "stroke color", baseBitmap, 48, 48, () -> createIcon("M4 12 L20 12", Color.BLUE));

      assertDistinctAndCached(
          "pixel size", baseBitmap, 64, 64, () -> createIcon("M4 12 L20 12", Color.RED));

      assertDistinctAndCached(
          "stroke width",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0)).setStrokeWidth(new DynamicFromObject(3.0));
            return svg;
          });

      assertDistinctAndCached(
          "stroke linecap",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0)).setStrokeLinecap(0);
            return svg;
          });

      assertDistinctAndCached(
          "stroke linejoin",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0)).setStrokeLinejoin(0);
            return svg;
          });

      assertDistinctAndCached(
          "opacity",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0)).setOpacity(0.5f);
            return svg;
          });

      assertDistinctAndCached(
          "path geometry", baseBitmap, 48, 48, () -> createIcon("M4 4 L20 20", Color.RED));

      assertDistinctAndCached(
          "viewBox",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            svg.setVbWidth(32f);
            return svg;
          });

      assertDistinctAndCached(
          "transform matrix",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0))
                .setMatrix(JavaOnlyArray.of(1.0, 0.0, 0.0, 1.0, 2.0, 0.0));
            return svg;
          });

      assertDistinctAndCached(
          "fill color",
          baseBitmap,
          48,
          48,
          () -> {
            SvgView svg = createIcon("M4 12 L20 12", Color.RED);
            ((PathView) svg.getChildAt(0)).setFill(JavaOnlyMap.of("type", 0, "payload", Color.GREEN));
            return svg;
          });

      // currentColor on root distinguishes icons using currentColor stroke and caches each variant.
      SvgView currA = createIcon("M4 12 L20 12", Color.RED);
      currA.setCurrentColor(Color.MAGENTA);
      ((PathView) currA.getChildAt(0)).setStroke(JavaOnlyMap.of("type", 2));
      Bitmap currAOut = drawSvg(currA, 48, 48);
      try {
        assertDistinctAndCached(
            "currentColor",
            currA.getCurrentBitmap(),
            48,
            48,
            () -> {
              SvgView svg = createIcon("M4 12 L20 12", Color.RED);
              svg.setCurrentColor(Color.CYAN);
              ((PathView) svg.getChildAt(0)).setStroke(JavaOnlyMap.of("type", 2));
              return svg;
            });
      } finally {
        currAOut.recycle();
      }

      // Display density change misses the old-density bitmap and shares among new-density peers.
      setDensity(3.0f);
      assertDistinctAndCached(
          "display density", baseBitmap, 48, 48, () -> createIcon("M4 12 L20 12", Color.RED));
    } finally {
      baseOut.recycle();
    }
  }

  @Test
  public void missesOnPrimitiveShapeGeometryAndGroupPropListChanges() {
    SvgView circleA = new SvgView(reactContext);
    circleA.setBitmapCacheForTesting(cache);
    CircleView c1 = new CircleView(reactContext);
    c1.setCx(new DynamicFromObject(12.0));
    c1.setCy(new DynamicFromObject(12.0));
    c1.setR(new DynamicFromObject(6.0));
    c1.setFill(JavaOnlyMap.of("type", 0, "payload", Color.RED));
    circleA.addView(c1);

    Bitmap outA = drawSvg(circleA, 48, 48);
    try {
      assertDistinctAndCached(
          "circle radius",
          circleA.getCurrentBitmap(),
          48,
          48,
          () -> {
            SvgView svg = new SvgView(reactContext);
            svg.setBitmapCacheForTesting(cache);
            CircleView c = new CircleView(reactContext);
            c.setCx(new DynamicFromObject(12.0));
            c.setCy(new DynamicFromObject(12.0));
            c.setR(new DynamicFromObject(8.0));
            c.setFill(JavaOnlyMap.of("type", 0, "payload", Color.RED));
            svg.addView(c);
            return svg;
          });
    } finally {
      outA.recycle();
    }

    // GroupView propList inheritance affects child rendering and stays cacheable.
    SvgView groupA = new SvgView(reactContext);
    groupA.setBitmapCacheForTesting(cache);
    GroupView g1 = new GroupView(reactContext);
    g1.setFill(JavaOnlyMap.of("type", 0, "payload", Color.YELLOW));
    g1.setPropList(JavaOnlyArray.of("fill"));
    RectView r1 = new RectView(reactContext);
    r1.setX(new DynamicFromObject(0.0));
    r1.setY(new DynamicFromObject(0.0));
    r1.setWidth(new DynamicFromObject(10.0));
    r1.setHeight(new DynamicFromObject(10.0));
    g1.addView(r1);
    groupA.addView(g1);

    Bitmap outGA = drawSvg(groupA, 48, 48);
    try {
      assertDistinctAndCached(
          "group propList",
          groupA.getCurrentBitmap(),
          48,
          48,
          () -> {
            SvgView svg = new SvgView(reactContext);
            svg.setBitmapCacheForTesting(cache);
            GroupView g = new GroupView(reactContext);
            g.setFill(JavaOnlyMap.of("type", 0, "payload", Color.YELLOW));
            RectView r = new RectView(reactContext);
            r.setX(new DynamicFromObject(0.0));
            r.setY(new DynamicFromObject(0.0));
            r.setWidth(new DynamicFromObject(10.0));
            r.setHeight(new DynamicFromObject(10.0));
            g.addView(r);
            svg.addView(g);
            return svg;
          });
    } finally {
      outGA.recycle();
    }
  }

  @Test
  public void lruEvictsLeastRecentlyUsedAndChargesKeyBytesWithoutRecycling() {
    // 10x10 ARGB_8888 = 400 bytes; 2-char keys = 4 bytes => 404 bytes per entry.
    // Budget = 808 bytes => holds at most 2 entries.
    SvgBitmapCache smallCache = new SvgBitmapCache(808, 10, 64, 808);
    Bitmap b1 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    Bitmap b2 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    Bitmap b3 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);

    assertTrue(smallCache.put("k1", b1));
    assertTrue(smallCache.put("k2", b2));
    // Touch k1 so k2 becomes least recently used.
    assertSame(b1, smallCache.get("k1"));
    assertTrue(smallCache.put("k3", b3));

    assertEquals(2, smallCache.size());
    assertEquals(808, smallCache.byteCount());
    assertSame(b1, smallCache.get("k1"));
    assertNull("least recently used entry must be evicted", smallCache.get("k2"));
    assertSame(b3, smallCache.get("k3"));
    assertFalse("evicted bitmap must never be recycled", b2.isRecycled());
  }

  @Test
  public void longKeyOnSmallViewportIsBoundedAndChargedToByteBudget() {
    // Small 48x48 viewport (9,216 pixel bytes) with a path exceeding maxKeyChars (512 chars)
    // must bypass the cache cleanly rather than retaining large key strings.
    SvgBitmapCache keyBounded = new SvgBitmapCache(64 * 1024, 32, 128, 32 * 1024, 512);
    StringBuilder longPath = new StringBuilder("M0 0");
    for (int i = 0; i < 200; i++) {
      longPath.append(" L10 10");
    }

    SvgView smallWithLongPath = createIcon("M4 12 L20 12", Color.WHITE);
    smallWithLongPath.setBitmapCacheForTesting(keyBounded);
    layoutView(smallWithLongPath, 48, 48);
    assertNotNull("control icon must be cacheable", keyBounded.buildKey(smallWithLongPath));

    ((PathView) smallWithLongPath.getChildAt(0)).setD(longPath.toString());
    assertNull(
        "small viewport with path exceeding key cap must bypass cache",
        keyBounded.buildKey(smallWithLongPath));

    Bitmap out = drawSvg(smallWithLongPath, 48, 48);
    try {
      Bitmap own = smallWithLongPath.getCurrentBitmap();
      assertNotNull(own);
      assertEquals(0, keyBounded.size());
      smallWithLongPath.onDetachedFromWindow();
      assertTrue("bypassed long-path bitmap must recycle privately on detach", own.isRecycled());
    } finally {
      out.recycle();
    }

    // Keys within maxKeyChars still count toward mCurrentBytes so many long keys cannot exceed
    // maxBytes even with tiny 2x2 (16-byte) bitmaps.
    SvgBitmapCache keyBudgetCache = new SvgBitmapCache(1000, 32, 64, 1000, 400);
    String keyA = "a".repeat(250); // 500 bytes
    String keyB = "b".repeat(250); // 500 bytes
    Bitmap tiny1 = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888); // 16 bytes
    Bitmap tiny2 = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888); // 16 bytes
    assertTrue(keyBudgetCache.put(keyA, tiny1));
    assertEquals(516, keyBudgetCache.byteCount());
    assertTrue(keyBudgetCache.put(keyB, tiny2));
    // 516 + 516 = 1032 > 1000 => keyA must be evicted by combined key+bitmap byte cap.
    assertEquals(1, keyBudgetCache.size());
    assertEquals(516, keyBudgetCache.byteCount());
    assertNull(keyBudgetCache.get(keyA));
    assertSame(tiny2, keyBudgetCache.get(keyB));
    assertFalse(tiny1.isRecycled());
  }

  @Test
  public void entryCountCapEnforcedEvenWhenUnderByteLimit() {
    SvgBitmapCache countCapped = new SvgBitmapCache(1024 * 1024, 2, 64, 64 * 1024);
    Bitmap b1 = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888);
    Bitmap b2 = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888);
    Bitmap b3 = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888);

    assertTrue(countCapped.put("a", b1));
    assertTrue(countCapped.put("b", b2));
    assertTrue(countCapped.put("c", b3));

    assertEquals(2, countCapped.size());
    assertNull(countCapped.get("a"));
    assertSame(b2, countCapped.get("b"));
    assertSame(b3, countCapped.get("c"));
    assertFalse(b1.isRecycled());
  }

  @Test
  public void oversizedSvgBypassesCacheAndRecyclesPrivatelyOnDetach() {
    // Cache max dimension is 128px; establish a cacheable 48x48 control first, then resize to 200x200.
    SvgView large = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull("48x48 control must be cacheable", cache.buildKey(large));

    Bitmap out = drawSvg(large, 200, 200);
    try {
      Bitmap own = large.getCurrentBitmap();
      assertNotNull(own);
      assertEquals("oversized SVG must not enter cache", 0, cache.size());
      large.onDetachedFromWindow();
      assertTrue("uncached private bitmap should still recycle on detach", own.isRecycled());
    } finally {
      out.recycle();
    }
  }

  @Test
  public void unsupportedFeaturesFallBackCleanlyAfterCacheableControl() {
    // 1. Gradient brush fill
    SvgView withGradient = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(withGradient));
    LinearGradientView grad = new LinearGradientView(reactContext);
    grad.setName("g");
    withGradient.addView(grad);
    assertNull("gradient child must bypass cache", cache.buildKey(withGradient));

    SvgView brushFill = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(brushFill));
    ((PathView) brushFill.getChildAt(0)).setFill(JavaOnlyMap.of("type", 1, "brushRef", "g"));
    assertNull("brush fill must bypass cache", cache.buildKey(brushFill));

    // 2. Dashed stroke (animated progress rings)
    SvgView dashed = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(dashed));
    ((PathView) dashed.getChildAt(0)).setStrokeDasharray(new DynamicFromObject("4 2"));
    assertNull("dashed stroke must bypass cache", cache.buildKey(dashed));

    // 3. Clip path / mask / filter
    SvgView clipped = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(clipped));
    ((PathView) clipped.getChildAt(0)).setClipPath("c1");
    assertNull("clipPath must bypass cache", cache.buildKey(clipped));

    SvgView masked = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(masked));
    ((PathView) masked.getChildAt(0)).setMask("m1");
    assertNull("mask must bypass cache", cache.buildKey(masked));

    SvgView filtered = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(filtered));
    ((PathView) filtered.getChildAt(0)).setFilter("f1");
    assertNull("filter must bypass cache", cache.buildKey(filtered));

    // 4. Text / Image children
    SvgView withText = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(withText));
    withText.addView(new TextView(reactContext));
    assertNull("TextView child must bypass cache", cache.buildKey(withText));

    SvgView withImage = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(withImage));
    withImage.addView(new ImageView(reactContext));
    assertNull("ImageView child must bypass cache", cache.buildKey(withImage));

    // 5. Interactive touch-responsible child
    SvgView responsible = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(responsible));
    ((PathView) responsible.getChildAt(0)).setResponsible(true);
    assertNull("responsible child must bypass cache", cache.buildKey(responsible));

    // 6. Font-relative units (em/ex) and Group font
    SvgView emStroke = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(emStroke));
    ((PathView) emStroke.getChildAt(0)).setStrokeWidth(new DynamicFromObject("1em"));
    assertNull("em unit must bypass cache", cache.buildKey(emStroke));

    SvgView groupWithFont = new SvgView(reactContext);
    groupWithFont.setBitmapCacheForTesting(cache);
    GroupView fontGroup = new GroupView(reactContext);
    PathView childPath = new PathView(reactContext);
    childPath.setD("M4 12 L20 12");
    fontGroup.addView(childPath);
    groupWithFont.addView(fontGroup);
    layoutView(groupWithFont, 48, 48);
    assertNotNull("plain GroupView control must be cacheable", cache.buildKey(groupWithFont));
    fontGroup.setFont(JavaOnlyMap.of("fontSize", 14));
    assertNull("GroupView with font must bypass cache", cache.buildKey(groupWithFont));

    // 7. toDataUrlTask and nested SvgView
    SvgView exporting = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    assertNotNull(cache.buildKey(exporting));
    exporting.setToDataUrlTask(() -> {});
    assertNull("toDataUrlTask must bypass cache", cache.buildKey(exporting));

    SvgView nested = new SvgView(reactContext);
    nested.setBitmapCacheForTesting(cache);
    GroupView wrapper = new GroupView(reactContext);
    PathView nestedSibling = new PathView(reactContext);
    nestedSibling.setD("M0 0 L10 10");
    wrapper.addView(nestedSibling);
    nested.addView(wrapper);
    layoutView(nested, 48, 48);
    assertNotNull(cache.buildKey(nested));
    wrapper.addView(new SvgView(reactContext));
    assertNull("nested SvgView must bypass cache", cache.buildKey(nested));

    // Verify rendering an unsupported dashed SVG still succeeds without populating the cache.
    Bitmap out = drawSvg(dashed, 48, 48);
    try {
      assertNotNull(dashed.getCurrentBitmap());
      assertEquals(0, cache.size());
    } finally {
      out.recycle();
    }
  }

  @Test
  public void trimMemoryAndConfigChangesEvictSafelyWithoutRecycling() {
    // 10x10 ARGB_8888 = 400 bytes + 2-byte key ("1") = 402 bytes each; 4 entries = 1608 bytes.
    SvgBitmapCache trimCache = new SvgBitmapCache(1608, 16, 64, 1608);
    Bitmap b1 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    Bitmap b2 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    Bitmap b3 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    Bitmap b4 = Bitmap.createBitmap(10, 10, Bitmap.Config.ARGB_8888);
    trimCache.put("1", b1);
    trimCache.put("2", b2);
    trimCache.put("3", b3);
    trimCache.put("4", b4);
    assertEquals(1608, trimCache.byteCount());

    // UI hidden trims down to <= half maxBytes (804 bytes => 2 entries).
    trimCache.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN);
    assertTrue(trimCache.byteCount() <= 804);
    assertEquals(2, trimCache.size());
    assertFalse(b1.isRecycled());
    assertFalse(b2.isRecycled());

    // Unrelated config change keeps remaining entries.
    trimCache.handleConfigurationChanged(ActivityInfo.CONFIG_ORIENTATION);
    assertEquals(2, trimCache.size());

    // UI mode (dark/light theme) clears cache without recycling.
    trimCache.handleConfigurationChanged(ActivityInfo.CONFIG_UI_MODE);
    assertEquals(0, trimCache.size());
    assertEquals(0, trimCache.byteCount());
    assertFalse(b3.isRecycled());
    assertFalse(b4.isRecycled());

    // Density change and background trim clear cache cleanly.
    trimCache.put("d", b3);
    trimCache.handleConfigurationChanged(ActivityInfo.CONFIG_DENSITY);
    assertEquals(0, trimCache.size());

    trimCache.put("bg", b4);
    trimCache.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND);
    assertEquals(0, trimCache.size());
    assertFalse(b4.isRecycled());
  }

  @Test
  public void resizeAndPropMutationRecomputeKeyWithoutRecyclingSharedBitmap() {
    SvgView first = createIcon("M4 12 L20 12", Color.WHITE);
    SvgView second = createIcon("M4 12 L20 12", Color.WHITE);
    Bitmap out1 = drawSvg(first, 48, 48);
    Bitmap out2 = drawSvg(second, 48, 48);
    try {
      Bitmap original = first.getCurrentBitmap();
      assertSame(original, second.getCurrentBitmap());

      // Resizing `first` must miss the 48x48 entry and leave the shared bitmap alive for `second`.
      Bitmap outResized = drawSvg(first, 64, 64);
      try {
        assertNotSame(original, first.getCurrentBitmap());
        assertFalse(original.isRecycled());
        assertEquals(2, cache.size());
      } finally {
        outResized.recycle();
      }

      // Mutating stroke color and invalidating `second` must switch to a fresh bitmap.
      ((PathView) second.getChildAt(0)).setStroke(JavaOnlyMap.of("type", 0, "payload", Color.CYAN));
      second.invalidate();
      Bitmap outMutated = drawSvg(second, 48, 48);
      try {
        assertNotSame(original, second.getCurrentBitmap());
        assertFalse(original.isRecycled());
        assertEquals(3, cache.size());
      } finally {
        outMutated.recycle();
      }
    } finally {
      out1.recycle();
      out2.recycle();
    }
  }

  @Test
  public void additionalStyleVariantsProduceDistinctCacheableKeysAndRegisterLowMemoryCallback() {
    // Empty SvgView bypasses cache even when sized.
    SvgView empty = new SvgView(reactContext);
    empty.setBitmapCacheForTesting(cache);
    layoutView(empty, 48, 48);
    assertNull(cache.buildKey(empty));

    SvgView base = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    String baseKey = cache.buildKey(base);
    assertNotNull(baseKey);

    SvgView hidden = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    ((PathView) hidden.getChildAt(0)).setDisplay("none");
    String hiddenKey = cache.buildKey(hidden);
    assertNotNull(hiddenKey);
    assertNotEquals(baseKey, hiddenKey);

    SvgView evenOdd = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    ((PathView) evenOdd.getChildAt(0)).setFillRule(0);
    String evenOddKey = cache.buildKey(evenOdd);
    assertNotNull(evenOddKey);
    assertNotEquals(baseKey, evenOddKey);

    SvgView nonScaling = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    ((PathView) nonScaling.getChildAt(0)).setVectorEffect(1);
    String nonScalingKey = cache.buildKey(nonScaling);
    assertNotNull(nonScalingKey);
    assertNotEquals(baseKey, nonScalingKey);

    SvgView diffStrokeOpacity = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    ((PathView) diffStrokeOpacity.getChildAt(0)).setStrokeOpacity(0.4f);
    String strokeOpacityKey = cache.buildKey(diffStrokeOpacity);
    assertNotNull(strokeOpacityKey);
    assertNotEquals(baseKey, strokeOpacityKey);

    SvgView diffMiter = createSizedIcon("M4 12 L20 12", Color.WHITE, 48, 48);
    ((PathView) diffMiter.getChildAt(0)).setStrokeMiterlimit(10f);
    String miterKey = cache.buildKey(diffMiter);
    assertNotNull(miterKey);
    assertNotEquals(baseKey, miterKey);

    // Shared cache registers ComponentCallbacks2 with Application and clears on onLowMemory.
    SvgBitmapCache shared = SvgBitmapCache.getShared(app);
    Bitmap sample = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888);
    assertTrue(shared.put("shared-key", sample));
    assertEquals(1, shared.size());
    app.onLowMemory();
    assertEquals(0, shared.size());
    assertFalse(sample.isRecycled());
  }
}
